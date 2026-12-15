/**
 * 聊天图表渲染器（Mermaid / PlantUML）
 *
 * markdown-renderer.ts 的 fence 规则只负责产出「图表块」容器骨架（头部栏 +
 * 占位 body + 隐藏源码 pre）；真正的图表产物在本模块中于 v-html 注入后异步生成。
 *
 * ==================== 设计要点 ====================
 *
 * 1. **懒加载 + 失败可重试**：mermaid 本体约 1MB+，经动态 import 只在首块图表
 *    出现时才拉取；初始化失败（如 chunk 加载失败）不缓存 rejection，下次再试。
 * 2. **Mermaid 本地渲染**：mermaid.render 产出 SVG 字符串（securityLevel:
 *    'strict'，图表文本中的 HTML 标签会被转义），直接注入 body；并发渲染经
 *    串行队列执行（mermaid 内部依赖全局临时容器）；出错时防御性清理其在
 *    document.body 残留的临时测量元素。
 * 3. **PlantUML 远程渲染**：PlantUML 是 Java 实现，无法在浏览器本地渲染；
 *    以 plantuml-encoder 编码源码后从官方公共服务器加载 SVG 图片，带超时
 *    守卫（服务器挂起时不会永远停在「渲染中」）。
 *    注意：这会把图表源码发送到 plantuml.com（img 请求），无网络时自动降级显示源码。
 * 4. **流式安全**：处于直播流中的消息（[data-streaming] 标记，见
 *    ChatMessageList.vue）其 DOM 会被逐 token 重写，此时跳过渲染；
 *    流结束后由 MutationObserver（含 data-streaming 属性过滤）+
 *    isAiResponding watch 双保险兜底触发。未闭合的 ```mermaid 围栏在
 *    markdown-it 中不产生 fence token，天然不会出现半截图表块。
 * 5. **失败降级且可分析**：解析/网络失败 → body 显示错误摘要 + 技术细节
 *    （如 mermaid 的行号级解析错误），并自动切换到源码视图，信息永不丢失。
 * 6. **保存为图片**：块的头部动作是单个「保存」按钮（component-image-save.ts
 *    的委托），把当前渲染产物导出为高清 PNG。本模块注册产物解析器
 *    （registerDiagramImageSource）：Mermaid 用本地 SVG 的原始文本（矢量，
 *    无级放大），PlantUML 用已加载 <img> 的 data URL。渲染未完成时返回
 *    null，保存侧回落到源码文本成图（信息不丢）。
 * 7. **旧结构升级**：历史会话中旧版渲染器产出的裸 <div class="mermaid">，
 *    扫描时就地升级为新图表块，历史记录里的图表同样获得渲染能力。
 */

import { t } from '@/utils/i18n'
import { getApiUrl } from '../../config/api-config';
import { escapeHtml } from './html-escape';
import {
  registerDiagramImageSource,
  type DiagramImageSource,
} from './component-image-save';

/** PlantUML 官方公共渲染服务（SVG 格式；img 加载不受扩展 CSP 限制） */
const PLANTUML_SERVER = 'https://www.plantuml.com/plantuml/svg/';

/** PlantUML 图片加载超时：服务器挂起（不触发 onerror/onload）时的兜底 */
const PLANTUML_TIMEOUT_MS = 20_000

/** 后端 PlantUML 服务超时（含排队 + 渲染；云端不可用后的降级路径） */
const PLANTUML_BACKEND_TIMEOUT_MS = 30_000;

/** 渲染失败时错误细节的展示截断长度（防止超长堆栈撑爆消息气泡） */
const ERROR_DETAIL_MAX_LENGTH = 300;

// ==================== Mermaid 懒加载（初始化一次 + 串行渲染队列） ====================

/** mermaid 单例（懒加载后持有） */
type MermaidModule = typeof import('mermaid')['default'];

let mermaidInitPromise: Promise<MermaidModule> | null = null;

/**
 * mermaid.render 内部依赖全局临时容器，并发调用可能互相污染产物；
 * 用 Promise 链把所有渲染任务排成串行队列。
 */
let renderQueueTail: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  // 前序任务无论成败都继续执行本任务（失败不应阻塞后续图表）
  const run = renderQueueTail.then(task, task);
  renderQueueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** 加载并初始化 Mermaid（幂等；初始化失败不缓存，下次调用自动重试） */
function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidInitPromise) {
    mermaidInitPromise = (async () => {
      const mermaid = (await import('mermaid')).default;
      mermaid.initialize({
        startOnLoad: false,
        // strict（默认）：图表文本中的 HTML 标签被转义，防注入
        securityLevel: 'strict',
        theme: 'default',
        fontFamily: "'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif",
      });
      return mermaid;
    })();
    // 失败（chunk 加载失败等）时重置：rejection 不永久缓存，
    // 否则一次瞬时故障会让本会话内所有后续图表全部失败且无法恢复
    mermaidInitPromise.catch(() => {
      mermaidInitPromise = null;
    });
  }
  return mermaidInitPromise;
}

// ==================== 单块渲染 ====================

/** 图表块序号（Mermaid 渲染需要全局唯一 id） */
let diagramSeq = 0;

/** 从错误/未知值中提取可读文本 */
function extractErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** 清理 mermaid.render 出错时可能残留在 body 的临时测量容器 */
function cleanupMermaidTempNodes(id: string): void {
  document.getElementById(id)?.remove();
  document.getElementById(`d${id}`)?.remove();
}

/** Mermaid：本地渲染 SVG，并归一化尺寸以自适应消息宽度 */
async function renderMermaidInto(body: HTMLElement, code: string): Promise<void> {
  const mermaid = await loadMermaid();
  const id = `an-diagram-${++diagramSeq}`;

  let svg = '';
  try {
    ({ svg } = await mermaid.render(id, code));
  } finally {
    cleanupMermaidTempNodes(id);
  }

  // 空产物防御：按失败处理并降级展示源码
  if (!svg || !svg.trim()) {
    throw new Error('Mermaid 渲染返回了空 SVG');
  }

  body.innerHTML = svg;
  // 归一化：去掉固定宽高，限制最大宽度，等比自适应（mermaid 默认输出像素定宽）
  const svgEl = body.querySelector('svg');
  if (svgEl) {
    svgEl.removeAttribute('width');
    svgEl.removeAttribute('height');
    svgEl.style.maxWidth = '100%';
    svgEl.style.height = 'auto';
    svgEl.style.display = 'block';
    svgEl.style.margin = '0 auto';
  }
}

/** PlantUML Base64 变体（官方 encode6bit；与 plantuml-encoder/lib/encode64.js 等价） */
function plantumlBase64(bytes: Uint8Array): string {
  const encode6bit = (value: number): string => {
    if (value < 10) return String.fromCharCode(48 + value);
    if (value < 36) return String.fromCharCode(65 + value - 10);
    if (value < 62) return String.fromCharCode(97 + value - 36);
    return value === 62 ? '-' : value === 63 ? '_' : '?';
  };
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b1 = bytes[i];
    const b2 = bytes[i + 1] ?? 0;
    const b3 = bytes[i + 2] ?? 0;
    out += encode6bit(b1 >> 2)
      + encode6bit(((b1 & 0x3) << 4) | (b2 >> 4))
      + encode6bit(((b2 & 0xf) << 2) | (b3 >> 6))
      + encode6bit(b3 & 0x3f);
  }
  return out;
}

/** 浏览器原生 deflate-raw（零依赖；不可用时抛出，由调用方回落到编码器包） */
async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('当前运行环境不支持 CompressionStream');
  }
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
  // 不同 TS lib 版本对 CompressionStream 的泛型标注不一致（BufferSource vs Uint8Array），
  // 这里只在类型层放宽，运行时语义不变
  const compressed = source.pipeThrough(
    new CompressionStream('deflate-raw') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
  );
  return new Uint8Array(await new Response(compressed).arrayBuffer());
}

/** 从编码器包模块里取出 encode（兼容 CJS / ESM / default 命名空间三种互操作形态） */
function pickEncoder(mod: unknown): ((code: string) => string) | null {
  if (typeof mod !== 'object' || mod === null) return null;
  const record = mod as { encode?: unknown; default?: unknown };
  const nested = typeof record.default === 'object' && record.default !== null
    ? (record.default as { encode?: unknown }).encode
    : undefined;
  for (const candidate of [record.encode, nested]) {
    if (typeof candidate === 'function') return candidate as (code: string) => string;
  }
  return null;
}

/**
 * PlantUML 源码 → 服务器 URL 段。
 * 优先浏览器原生 deflate-raw（零依赖、无打包互操作风险），不可用时回落 plantuml-encoder 的
 * `encode`（该包的真实导出是 encode/decode；encode64 只是其内部模块名，不是导出，
 * 调用它必然得到 “encode64 is not a function”）。
 */
async function encodePlantuml(code: string): Promise<string> {
  try {
    const encoded = plantumlBase64(await deflateRaw(new TextEncoder().encode(code)));
    if (encoded) return encoded;
  } catch (error) {
    console.info(`[DiagramRenderer] 原生 deflate 不可用，回落 plantuml-encoder: ${extractErrorMessage(error)}`);
  }
  const encode = pickEncoder(await import('plantuml-encoder'));
  const encoded = encode ? encode(code) : '';
  if (!encoded) throw new Error('PlantUML 源码编码失败（编码器不可用或源码为空）');
  return encoded;
}

/** 释放上一次后端渲染留下的 object URL（重渲染同一块时不泄漏） */
function releaseObjectUrl(body: HTMLElement): void {
  const previous = body.dataset.objectUrl;
  if (previous) {
    URL.revokeObjectURL(previous);
    delete body.dataset.objectUrl;
  }
}

/** 给 Promise 加超时（后端调用没有原生超时，挂了必须能降级） */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error(`${label}在 ${Math.round(ms / 1000)} 秒内未响应`)),
      ms,
    );
    promise.then(
      (value) => { window.clearTimeout(timer); resolve(value); },
      (error) => { window.clearTimeout(timer); reject(error); },
    );
  });
}

/** 往 body 里挂一张图片并等它加载完成（带超时守卫与网络终止） */
function loadImage(body: HTMLElement, src: string, timeoutMs: number): Promise<void> {
  const img = document.createElement('img');
  img.alt = 'PlantUML diagram';
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      // 置空 src 终止仍挂起的网络请求，避免孤儿加载
      img.src = '';
      img.remove();
      reject(new Error(`PlantUML 图片在 ${Math.round(timeoutMs / 1000)} 秒内未加载完成（网络被拦截或服务不可用）`));
    }, timeoutMs);

    img.onload = () => {
      window.clearTimeout(timer);
      resolve();
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      img.remove();
      reject(new Error('PlantUML 图片加载失败（网络不可达、服务拒绝或源码超出 URL 长度限制）'));
    };

    body.appendChild(img);
    img.src = src;
  });
}

/** 后端 PlantUML 渲染（返回 PNG Blob）。端点与主应用一致：POST /api/v1/tool-box/plant-uml */
async function renderPlantumlByBackend(code: string): Promise<Blob> {
  const response = await fetch(getApiUrl('/api/v1/tool-box/plant-uml'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ umlCode: code }),
  });
  if (!response.ok) throw new Error(`后端 PlantUML 服务返回 ${response.status}`);
  return await response.blob();
}

/**
 * PlantUML：首选云端公开服务（SVG，矢量可缩放），不可用时降级到本机后端服务（PNG，同源）。
 * 两条路径都失败才抛出，由调用方切到错误态 + 源码视图（信息不丢）。
 */
async function renderPlantumlInto(body: HTMLElement, code: string): Promise<void> {
  releaseObjectUrl(body);
  body.innerHTML = '';

  // 1) 云端公开服务
  let cloudError = '';
  try {
    const encoded = await encodePlantuml(code);
    await loadImage(body, `${PLANTUML_SERVER}${encoded}`, PLANTUML_TIMEOUT_MS);
    body.dataset.diagramSource = 'cloud';
    return;
  } catch (error) {
    cloudError = extractErrorMessage(error);
    console.warn(`[DiagramRenderer] 云端 PlantUML 服务不可用，降级后端渲染: ${cloudError}`);
  }

  // 2) 本机后端服务（同源、无跨域限制；返回 PNG）
  body.innerHTML = '';
  try {
    const blob = await withTimeout(
      renderPlantumlByBackend(code),
      PLANTUML_BACKEND_TIMEOUT_MS,
      '后端 PlantUML 服务',
    );
    const url = URL.createObjectURL(blob);
    body.dataset.objectUrl = url;
    await loadImage(body, url, PLANTUML_BACKEND_TIMEOUT_MS);
    body.dataset.diagramSource = 'backend';
    const note = document.createElement('div');
    note.className = 'diagram-source-note';
    note.textContent = t('sidepanel.chat.diagramRenderedByBackend');
    body.appendChild(note);
    return;
  } catch (error) {
    throw new Error(
      `云端与后端 PlantUML 服务均不可用（云端：${cloudError}；后端：${extractErrorMessage(error)}）`,
    );
  }
}

/**
 * 构造失败态 body 内容：错误摘要（i18n）+ 技术细节（截断），
 * 细节保留 mermaid 行号级解析信息等可分析线索。
 */
function buildErrorMarkup(detail: string): string {
  const summary = escapeHtml(t('sidepanel.chat.diagramRenderFailed'));
  const clipped = detail.slice(0, ERROR_DETAIL_MAX_LENGTH);
  return (
    `<div class="diagram-error">${summary}</div>` +
    `<div class="diagram-error-detail">${escapeHtml(clipped)}</div>`
  );
}

/** 渲染单个图表块（状态机推进 + 失败降级为源码视图） */
async function renderDiagramBlock(block: HTMLElement): Promise<void> {
  // kind 归一化：结构被篡改时按 mermaid 处理（与产出侧白名单一致）
  const kind = block.dataset.diagramKind === 'plantuml' ? 'plantuml' : 'mermaid';
  const body = block.querySelector<HTMLElement>('.diagram-body');
  if (!body) {
    // 结构损坏（无 body 可写）：仅置错误态并记录，无法进一步展示
    block.dataset.diagramState = 'error';
    console.warn('[DiagramRenderer] 图表块结构异常：缺少 .diagram-body');
    return;
  }

  const code = block.querySelector('.diagram-source code')?.textContent ?? '';
  if (!code.trim()) {
    block.dataset.diagramState = 'error';
    body.innerHTML = buildErrorMarkup('图表源码为空');
    return;
  }

  block.dataset.diagramState = 'rendering';
  try {
    if (kind === 'plantuml') {
      await renderPlantumlInto(body, code);
    } else {
      await enqueue(() => renderMermaidInto(body, code));
    }
    block.dataset.diagramState = 'done';
  } catch (error) {
    const detail = extractErrorMessage(error);
    console.warn(`[DiagramRenderer] ${kind} 图表渲染失败: ${detail}`);
    block.dataset.diagramState = 'error';
    body.innerHTML = buildErrorMarkup(detail);
    // 失败降级：错误条与源码同时展示（错误摘要 + 原始代码互为印证），
    // 用户仍可读到完整图表代码——源码没有切换入口，因此直接展开
    block.classList.add('show-source');
  }
}

// ==================== 保存为图片的产物解析 ====================

/**
 * 图表块 → 可栅格化产物（供 component-image-save 使用）。
 *
 * Mermaid：body 内的 <svg> 取原始文本——矢量源按 viewBox 放大导出，
 * 与页面上的像素尺寸无关（页面缩窄也不糊）。
 * PlantUML：body 内的 <img> 取 data URL（远程 SVG 已解码成位图，
 * 按原始分辨率放大）。
 * 渲染未完成 / 渲染失败（body 里是错误条）→ null，保存侧回落源码文本。
 */
function diagramImageSource(block: HTMLElement): DiagramImageSource | null {
  const body = block.querySelector<HTMLElement>('.diagram-body');
  if (!body || block.dataset.diagramState !== 'done') return null;

  const svg = body.querySelector('svg');
  if (svg) {
    const text = new XMLSerializer().serializeToString(svg);
    if (text.includes('<svg')) return { kind: 'svg', svg: text };
    return null;
  }

  const image = body.querySelector('img');
  if (image?.src) {
    if (image.src.startsWith('data:')) return { kind: 'dataUrl', dataUrl: image.src };
    // 远程 src 走不了 canvas（跨源污染）：回落 null，保存侧存源码文本
    return null;
  }
  return null;
}

registerDiagramImageSource(diagramImageSource);

// ==================== 旧结构升级 ====================

/**
 * 就地升级旧版渲染器产出的裸 <div class="mermaid">源码</div>。
 * 新结构契约见 markdown-renderer.buildDiagramBlock；此处用 DOM API
 * 重建同构节点，升级后与新版消息走完全相同的渲染 / 保存链路。
 */
function upgradeLegacyMermaidBlocks(root: ParentNode): void {
  // 新图表块内部不含 .mermaid 类名，命中即旧结构
  const legacyBlocks = root.querySelectorAll<HTMLElement>('.mermaid');
  for (const legacy of legacyBlocks) {
    const code = legacy.textContent ?? '';
    if (!code.trim()) {
      legacy.remove();
      continue;
    }
    const block = document.createElement('div');
    block.className = 'diagram-block';
    block.dataset.diagramKind = 'mermaid';
    block.dataset.diagramState = 'pending';

    const header = document.createElement('div');
    header.className = 'diagram-header';

    const label = document.createElement('span');
    label.className = 'diagram-lang-label';
    label.textContent = t('sidepanel.chat.diagramMermaidLabel');
    header.appendChild(label);

    // 头部动作与新版一致：单个「保存」按钮（无复制 / 切换）
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'code-copy-btn component-save-btn';
    save.dataset.saveIdleLabel = t('sidepanel.chat.saveImageLabel');
    save.dataset.saveDoneLabel = t('sidepanel.chat.saveImageDoneLabel');
    save.textContent = t('sidepanel.chat.saveImageLabel');
    header.appendChild(save);

    const body = document.createElement('div');
    body.className = 'diagram-body';
    body.textContent = t('sidepanel.chat.diagramRendering');

    const pre = document.createElement('pre');
    pre.className = 'diagram-source';
    const codeEl = document.createElement('code');
    codeEl.textContent = code; // textContent 赋值即转义
    pre.appendChild(codeEl);

    block.appendChild(header);
    block.appendChild(body);
    block.appendChild(pre);
    legacy.replaceWith(block);
  }
}

// ==================== 对外入口 ====================

/**
 * 扫描并渲染容器内所有待处理图表块（幂等；可安全地被高频调用）。
 * 直播流中的消息（[data-streaming]）会被跳过，等待流结束后的兜底扫描。
 */
export function processDiagrams(root: ParentNode): void {
  if (typeof document === 'undefined') return;

  upgradeLegacyMermaidBlocks(root);

  const pending = root.querySelectorAll<HTMLElement>('.diagram-block[data-diagram-state="pending"]');
  for (const block of pending) {
    // 直播跳过（带稳定区豁免，同 chart-renderer）：活动尾部的块会被 token
    // 重写销毁；MarkdownText 冻结段（[data-md-stable]）内的围栏闭合即渲染
    if (block.closest('[data-streaming]') && !block.closest('[data-md-stable]')) continue;
    // renderDiagramBlock 的同步前缀会立即把状态推进到 rendering，
    // 去抖期间再次扫描不会重复渲染同一块
    void renderDiagramBlock(block);
  }
}

let handlerInstalled = false;

/**
 * 扫描器入口（幂等；仅 DOM 上下文生效）。
 *
 * 块的头部动作只有一个「保存」按钮，其委托装在 component-image-save.ts
 * （与 markdown-renderer 同一处），本模块不再自带点击委托——避免两条
 * 委托链对同一按钮各做各的事。
 */
export function installDiagramRenderer(): void {
  if (handlerInstalled || typeof document === 'undefined') return;
  handlerInstalled = true;
}
