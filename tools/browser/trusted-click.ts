/**
 * 可信点击的宿主侧执行体（CDP `Input.dispatchMouseEvent`）——交互类工具共用。
 *
 * 为什么单独成模块：可信点击 =「几何采集 → 拒绝条件判定 → 派发」三步，其中
 * 第一步与第三步是纯机制（采集荷载在 `trusted-click-geometry.ts`），不含任何
 * 工具语义。browser_interact 的 `trusted=true` 是第一个使用方；网页上传
 * （browser_upload）对「选择文件」类按钮做诱导时同样需要一次**真实用户等价**
 * 的点击——合成点击没有用户激活，页面里的 `input.click()` 根本打不开文件选择器，
 * 而可信点击可以。两个工具各抄一份派发序列（移动 → 按下 → 必须配对释放）
 * 迟早漂移，所以机制只存在一份。
 *
 * 契约：
 *   - `collectTrustedClickGeometry`：在目标 frame 的隔离世界量出顶层视口坐标并做
 *     命中检查；任何无法安全点击的情形都返回 `{ error }`（引用失效、不可见、
 *     跨源 frame 无法换算坐标等），调用方据此在**派发之前**收手。
 *   - `describeTrustedClickRefusal`：把「量到了但不能点」的三种情形（不可见 /
 *     不在视口内 / 被遮挡）转成带修复指引的错误文案。可见性判定与修复指引必须
 *     同源，否则两个工具对同一个几何结果会给出不同的放行结论。
 *   - `dispatchTrustedClick`：move → press → release。按下后任何异常都会补发
 *     release，页面不会留下「鼠标一直按着」的状态。
 */
import type { ToolExecutionContext } from '../registry';
import { executeScriptBounded } from '../common/frame-read';
import {
  trustedClickGeometryPayload,
  type TrustedClickGeometry,
} from './trusted-click-geometry';
import { boundedText, textCommand } from './text-runtime';
import { cdpSession } from './cdp-session';

/** 几何采集结果：可点则给出完整几何，否则给出可读的拒绝原因。 */
export type TrustedClickGeometryResult = TrustedClickGeometry | { error: string };

/**
 * 采集可信点击所需的几何信息（元素视口坐标 + frame 偏移 + 命中检查）。
 *
 * 必须在**目标 frame 内**注入：getBoundingClientRect() 返回的是 frame 局部
 * 坐标，直接拿去派发会点到错误位置（多层 iframe 会累积偏差）。
 */
export async function collectTrustedClickGeometry(
  tabId: number,
  frameId: number,
  elementId: string,
  context?: ToolExecutionContext,
): Promise<TrustedClickGeometryResult> {
  const results = await boundedText(
    executeScriptBounded({
      target: { tabId, frameIds: [frameId] },
      world: 'ISOLATED',
      func: trustedClickGeometryPayload,
      args: [elementId],
    }, undefined, undefined, context),
    '采集点击坐标',
  );
  const payload = results[0]?.result as TrustedClickGeometryResult | undefined;
  if (!payload) return { error: 'INJECTION_NO_RESULT：目标 frame 未返回几何信息' };
  return payload;
}

/**
 * 「量到了但不能点」的统一判定与文案。
 * 返回 null 表示可以派发；否则返回带修复指引的错误文案。
 */
export function describeTrustedClickRefusal(geometry: TrustedClickGeometry): string | null {
  if (!geometry.visible)
    return (
      'NOT_RENDERED：目标不可见（隐藏或零面积），无法派发可信点击。' +
      '若目标是自定义控件的可见表面，请对可见表面（label/包装器）使用 trusted 点击。'
    );
  if (!geometry.inViewport)
    return (
      'OFFSCREEN：目标不在视口内，无法派发可信点击。' +
      '请先用 browser_interact(action="scroll") 把它滚入视口，或改用合成点击。'
    );
  if (!geometry.hitTarget)
    return (
      `OBSCURED：目标的可点位置被其它元素遮挡（命中 ${geometry.hitDescription}）。` +
      '请先关闭遮挡物，或改用合成点击。'
    );
  return null;
}

/**
 * 派发可信鼠标点击（CDP Input.dispatchMouseEvent）。
 *
 * 事件序列与真实鼠标一致：move → press → release。CDP 注入的事件在页面侧
 * isTrusted=true，React/Vue 的受控状态因此会正常响应；对 file input 的激活
 * 也带有用户激活，能打开文件选择器。
 */
export async function dispatchTrustedClick(
  tabId: number,
  x: number,
  y: number,
  context?: ToolExecutionContext,
): Promise<void> {
  await boundedText(cdpSession.attach(tabId, context), '附加调试会话');
  const epoch = cdpSession.getEpoch(tabId);
  const send = async (type: string, extra: Record<string, unknown>) => {
    await textCommand(
      tabId,
      'Input.dispatchMouseEvent',
      { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra },
      undefined,
      context,
    );
  };
  // 先移动到目标（部分框架在 hover 时才渲染出可点表面）
  await textCommand(
    tabId,
    'Input.dispatchMouseEvent',
    { type: 'mouseMoved', x, y, button: 'none', buttons: 0, clickCount: 0 },
    undefined,
    context,
  );
  if (cdpSession.getEpoch(tabId) !== epoch)
    throw new Error('STALE_SESSION：调试会话变化');
  // press/release 必须配对：按下后任何异常都必须释放，否则页面会留下
  // 「鼠标一直按着」的状态（拖拽选择、拖动排序全被带偏）。
  let pressed = false;
  try {
    await send('mousePressed', {});
    pressed = true;
    if (cdpSession.getEpoch(tabId) !== epoch)
      throw new Error('STALE_SESSION：调试会话变化');
  } finally {
    if (pressed) await send('mouseReleased', {}).catch(() => undefined);
  }
}
