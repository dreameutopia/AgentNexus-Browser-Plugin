/**
 * 原生上传通道的 CDP 机制层——browser_upload(action="set_files") 的页面侧执行件。
 *
 * 「原生」的含义：文件由**浏览器本体**装载（CDP `DOM.setFileInputFiles`），input /
 * change 事件由浏览器派发（isTrusted=true，实测），页面拿到的是真实磁盘文件，
 * 没有 base64 往返、没有页面内存压力。这是与真实用户「点选择文件 → 在系统对话框
 * 里选中」最接近的等价路径，也是它被定为首选通道的原因。
 *
 * 本文件只提供机制，不含装载策略（策略在 upload-tool.ts）：
 *
 *   1. `resolveCdpFrameId`   扩展 frameId → CDP FrameId。两套编号互不相干
 *                            （CDP 是随机十六进制串），必须映射；映射依据是
 *                            「frame 自身到顶层的 URL 链」在 webNavigation 与
 *                            Page.getFrameTree 两侧逐一相等且**全页唯一**。
 *   2. `locateFileInput`     沿跨影子根的定位路径，用 DOM 域逐级 querySelector
 *                            找到 input，并与其稳定属性做交叉核对。
 *   3. `FileChooserCapture`  拦截文件选择器并捕获 `Page.fileChooserOpened`：
 *                            真实用户等价路径的第二种形态——可信点击「选择文件」
 *                            按钮，页面自己打开的那个 input 由事件直接给出
 *                            （backendNodeId），无需任何 frame 映射与选择器。
 *   4. `setFilesNative`      `DOM.setFileInputFiles` + 只读回读。
 *
 * ────────────────────────── 实测得到的边界（Chromium 157） ──────────────────────────
 *
 *   - `DOM.setFileInputFiles` **总是**派发可信的 input + change 事件：不需要、也
 *     不应该再补发合成事件（补发 = 对受控组件二次 change，重复上传的来源）。
 *     所以这里不挂事件计数器、不往页面世界写任何属性。
 *   - 该命令不校验磁盘路径是否存在（不存在的路径也会「成功」并得到一个 0 字节
 *     的同名 File）；多文件传给单选 input 会被**静默截断成第一个**；`files: []`
 *     是 no-op。因此装载前必须自检 multiple，装载后必须按「名字 + 字节数」回读。
 *   - 合成点击（无用户激活）打不开文件选择器；可信点击可以。拦截开启后原生对话框
 *     不会出现，只发事件；`cancel:true` 会给页面补发一个可信的 cancel 事件。
 *   - 跨进程 frame（跨站 iframe）不在页面会话的 frame 树里，DOM 域也触达不到——
 *     这类 frame 里的控件无法原生装载，由调用方回退注入通道。
 *   - 回读可能显示 input 已被页面清空：不少上传库读完 change 事件里的 files 后
 *     立刻重置 input（react-dropzone 等），这是「页面已消费」而非「装载失败」。
 */

import type { ToolExecutionContext } from '../registry';
import { withDeadline } from '../common/frame-read';
import { browserChrome } from './browser-scope';
import { textCommand } from './text-runtime';
import { cdpSession } from './cdp-session';
import {
  collectTrustedClickGeometry,
  describeTrustedClickRefusal,
  dispatchTrustedClick,
} from './trusted-click';
import type { UploadPierceStep, UploadTargetFingerprint } from './upload-target-payload';

export type NativeErrorCode =
  /** 调试器无法附加 / 被占用 */
  | 'DEBUGGER_UNAVAILABLE'
  /** 目标 frame 无法由页面调试会话触达（跨进程、已移除、URL 链有歧义） */
  | 'FRAME_UNREACHABLE'
  /** 按 frame 映射 + 定位路径找不到目标 input */
  | 'INPUT_NOT_LOCATABLE'
  /** 找到的节点与隔离世界判定的不是同一个控件（frame 映射是启发式的，必须核对） */
  | 'TARGET_MISMATCH'
  /** 无法对目标做可信点击（不可见 / 不在视口内 / 被遮挡 / 跨源 frame 无法换算坐标） */
  | 'ACTIVATION_REFUSED'
  /** 页面打开了无法代填的文件选择器（File System Access API 的 showOpenFilePicker） */
  | 'PICKER_UNSUPPORTED'
  /** 命令已发出但结果无法确认——可能已经装载 */
  | 'LOAD_UNCONFIRMED'
  | 'CDP_ERROR';

/** 原生通道的结构化失败。`loaded=true` 表示文件可能已交给页面，调用方不得回退重装。 */
export class UploadNativeError extends Error {
  constructor(
    readonly code: NativeErrorCode,
    message: string,
    readonly loaded = false,
  ) {
    super(`${code}：${message}`);
    this.name = 'UploadNativeError';
  }
}

interface CdpFrame {
  id: string;
  parentId?: string;
  url: string;
}

interface CdpFrameTree {
  frame: CdpFrame;
  childFrames?: CdpFrameTree[];
}

interface CdpNode {
  nodeId: number;
  backendNodeId?: number;
  nodeName?: string;
  nodeType?: number;
  attributes?: string[];
  children?: CdpNode[];
  contentDocument?: CdpNode;
  shadowRoots?: CdpNode[];
}

interface NavigationFrame {
  frameId: number;
  parentFrameId: number;
  url?: string;
}

const OBJECT_GROUP = 'agentnexus-upload';

/** 装载后只读回读用的函数（在节点所在世界的包装对象上执行，不写任何属性）。 */
const READ_INPUT_FILES = `function() {
  try {
    var files = this.files ? Array.prototype.map.call(this.files, function (file) {
      return { name: file.name, size: file.size, type: file.type };
    }) : [];
    return { ok: true, files: files };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}`;

export interface ExpectedFile {
  name: string;
  size: number;
}

export type NativeReadback = 'matched' | 'cleared_by_page' | 'changed_by_page' | 'unavailable';

export interface NativeLoadSuccess {
  ok: true;
  backendNodeId: number;
  files: ExpectedFile[];
  readback: NativeReadback;
}

export type NativeLoadResult = NativeLoadSuccess | { ok: false; reason: string };

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** 命令/等待类错误是否为「超时」：动作可能已经执行，不能当成「未派发」。 */
export const isTimeoutError = (error: unknown): boolean =>
  /TIMEOUT|INJECTION_TIMEOUT|预算已用尽|budget/i.test(errorText(error));

/** DOM / Page 命令的统一出口：任何失败都收敛成 UploadNativeError（超时类保留不确定性语义）。 */
async function cdp<T>(
  tabId: number,
  method: string,
  params: Record<string, unknown>,
  context?: ToolExecutionContext | undefined,
  timeoutMs = 8000,
): Promise<T> {
  try {
    return await textCommand<T>(tabId, method, params, timeoutMs, context);
  } catch (error) {
    if (isTimeoutError(error)) throw error;
    throw new UploadNativeError('CDP_ERROR', `${method} 失败：${errorText(error)}`);
  }
}

// ────────────────────────── 1. frame 映射 ──────────────────────────

/** 两侧 URL 口径对齐：CDP 的 frame.url 不含 fragment，webNavigation 侧统一剥掉。 */
const normalizeUrl = (url: string | undefined): string => (typeof url === 'string' ? url.split('#')[0] : '');

const flattenFrameTree = (tree: CdpFrameTree): CdpFrame[] => {
  const frames: CdpFrame[] = [];
  const visit = (node: CdpFrameTree | undefined, depth: number): void => {
    if (!node?.frame || depth > 32) return;
    frames.push(node.frame);
    for (const child of node.childFrames || []) visit(child, depth + 1);
  };
  visit(tree, 0);
  return frames;
};

/** frame 自身到顶层的 URL 链（含自身）。 */
const urlChainOf = (
  frame: CdpFrame,
  byId: Map<string, CdpFrame>,
): string[] => {
  const chain: string[] = [];
  let cursor: CdpFrame | undefined = frame;
  for (let guard = 0; cursor && guard < 32; guard++) {
    chain.push(normalizeUrl(cursor.url));
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return chain;
};

const sameChain = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((url, index) => url === b[index]);

/**
 * 扩展 frameId（chrome.scripting / webNavigation 的整数编号）→ CDP FrameId。
 *
 * 为什么必须映射：`Page.fileChooserOpened`、`DOM.getFrameOwner` 用的是 CDP 的
 * FrameId（随机十六进制串），与扩展 frameId 没有任何换算关系。主 frame 直接取
 * 根；子 frame 按「到顶层的 URL 链」在两份清单里配对——链不唯一（同 URL 的
 * 兄弟 iframe、多个 about:blank）时拒绝而不是猜：装错 frame 等于把文件交给
 * 另一个页面。
 */
export async function resolveCdpFrameId(
  tabId: number,
  frameId: number,
  context?: ToolExecutionContext,
): Promise<{ id: string; isRoot: boolean }> {
  const tree = await cdp<{ frameTree: CdpFrameTree }>(tabId, 'Page.getFrameTree', {}, context, 5000);
  const root = tree?.frameTree?.frame;
  if (!root || typeof root.id !== 'string' || !root.id)
    throw new UploadNativeError('CDP_ERROR', 'Page.getFrameTree 未返回有效的 frame 树');
  if (frameId === 0) return { id: root.id, isRoot: true };

  let navigation: NavigationFrame[] | undefined;
  try {
    const listed = await withDeadline(
      () => browserChrome(context).webNavigation.getAllFrames({ tabId }),
      3000,
      '枚举页面 frame',
    );
    if (Array.isArray(listed)) navigation = listed as NavigationFrame[];
  } catch {
    /* webNavigation 不可用：下方按「不可达」收敛 */
  }
  const own = navigation?.find((frame) => frame?.frameId === frameId);
  if (!navigation || !own)
    throw new UploadNativeError(
      'FRAME_UNREACHABLE',
      `frameId=${frameId} 不在页面 frame 清单中（已移除，或当前环境无法枚举 frame）`,
    );

  const navigationById = new Map(navigation.map((frame) => [frame.frameId, frame]));
  const wanted: string[] = [];
  for (let cursor: NavigationFrame | undefined = own, guard = 0; cursor && guard < 32; guard++) {
    wanted.push(normalizeUrl(cursor.url));
    cursor = cursor.parentFrameId >= 0 ? navigationById.get(cursor.parentFrameId) : undefined;
  }
  const frames = flattenFrameTree(tree.frameTree);
  const byId = new Map(frames.map((frame) => [frame.id, frame]));
  const matches = frames.filter((frame) => sameChain(urlChainOf(frame, byId), wanted));
  if (matches.length === 1) return { id: matches[0].id, isRoot: false };
  throw new UploadNativeError(
    'FRAME_UNREACHABLE',
    matches.length === 0
      ? `frameId=${frameId} 的 URL 链在调试会话的 frame 树里没有对应节点（可能是跨进程 frame，原生通道触达不到）`
      : `frameId=${frameId} 的 URL 链在页面里有 ${matches.length} 个相同的 frame，无法唯一对应`,
  );
}

// ────────────────────────── 2. DOM 域定位 ──────────────────────────

const attributesToRecord = (attributes?: string[]): Record<string, string> => {
  const record: Record<string, string> = {};
  for (let index = 0; index < (attributes?.length || 0); index += 2)
    record[attributes![index]] = attributes![index + 1];
  return record;
};

/** 节点是否为 file input，且与隔离世界给出的稳定属性一致。 */
const describeFileInput = (
  node: CdpNode | undefined,
): { ok: true; attrs: Record<string, string> } | { ok: false; reason: string } => {
  const attrs = attributesToRecord(node?.attributes);
  if (node?.nodeName?.toUpperCase() !== 'INPUT' || attrs.type?.toLowerCase() !== 'file')
    return { ok: false, reason: '目标节点不是 file input（页面可能已变化）' };
  return { ok: true, attrs };
};

const matchesFingerprint = (
  attrs: Record<string, string>,
  fingerprint: UploadTargetFingerprint,
): boolean =>
  (attrs.id || '') === fingerprint.id &&
  (attrs.name || '') === fingerprint.name &&
  (attrs.accept || '') === fingerprint.accept &&
  (attrs.multiple !== undefined) === fingerprint.multiple;

/**
 * 沿定位路径找到一个节点，返回它的 backendNodeId 与节点描述。
 *
 * 路径由隔离世界按 composed tree 生成；DOM 域的 `pierce` 能进入**封闭**影子根
 * （CDP 创建的世界里 `element.shadowRoot` 为 null，只有 DOM 域可达），所以
 * Web Component 包壳里的节点也能被定位。
 */
async function locateNode(
  tabId: number,
  frame: { id: string; isRoot: boolean },
  path: UploadPierceStep[],
  context?: ToolExecutionContext,
): Promise<{ backendNodeId: number; node: CdpNode }> {
  if (!Array.isArray(path) || !path.length)
    throw new UploadNativeError('INPUT_NOT_LOCATABLE', '目标没有可用的定位路径');
  let nodeId: number;
  if (frame.isRoot) {
    const document = await cdp<{ root: CdpNode }>(tabId, 'DOM.getDocument', { depth: 0 }, context);
    const rootId: number | undefined = document?.root?.nodeId;
    if (!rootId) throw new UploadNativeError('CDP_ERROR', 'DOM.getDocument 未返回文档节点');
    nodeId = rootId;
  } else {
    let owner: { backendNodeId?: number } | undefined;
    try {
      owner = await cdp<{ backendNodeId?: number }>(tabId, 'DOM.getFrameOwner', { frameId: frame.id }, context);
    } catch (error) {
      if (isTimeoutError(error)) throw error;
      throw new UploadNativeError(
        'FRAME_UNREACHABLE',
        `frameId 对应的 frame 不能由当前调试会话触达（${errorText(error)}）；跨进程 frame 的上传控件需要走注入通道`,
      );
    }
    if (!owner?.backendNodeId)
      throw new UploadNativeError('FRAME_UNREACHABLE', 'DOM.getFrameOwner 未返回 frame 的宿主元素');
    const described = await cdp<{ node: CdpNode }>(
      tabId,
      'DOM.describeNode',
      { backendNodeId: owner.backendNodeId, depth: 0, pierce: true },
      context,
    );
    const contentId: number | undefined = described?.node?.contentDocument?.nodeId;
    if (!contentId)
      throw new UploadNativeError('FRAME_UNREACHABLE', '目标 frame 的文档不可达（可能已导航或为跨进程 frame）');
    nodeId = contentId;
  }

  for (const step of path) {
    if (!step?.selector) throw new UploadNativeError('INPUT_NOT_LOCATABLE', '定位路径含空选择器');
    if (step.shadow) {
      const described = await cdp<{ node: CdpNode }>(tabId, 'DOM.describeNode', { nodeId, depth: 0, pierce: true }, context);
      let found = 0;
      for (const shadowRoot of described?.node?.shadowRoots || []) {
        if (!shadowRoot.nodeId) continue;
        const queried = await cdp<{ nodeId: number }>(tabId, 'DOM.querySelector', { nodeId: shadowRoot.nodeId, selector: step.selector }, context);
        const hit: number | undefined = queried?.nodeId;
        if (hit) {
          found = hit;
          break;
        }
      }
      if (!found) throw new UploadNativeError('INPUT_NOT_LOCATABLE', `在影子根内未命中 ${step.selector}（页面可能已变化）`);
      nodeId = found;
      continue;
    }
    const queried = await cdp<{ nodeId: number }>(tabId, 'DOM.querySelector', { nodeId, selector: step.selector }, context);
    const hit: number | undefined = queried?.nodeId;
    if (!hit) throw new UploadNativeError('INPUT_NOT_LOCATABLE', `未命中 ${step.selector}（页面可能已变化）`);
    nodeId = hit;
  }

  const final = await cdp<{ node: CdpNode }>(tabId, 'DOM.describeNode', { nodeId, depth: 0 }, context);
  const backendNodeId: number | undefined = final?.node?.backendNodeId;
  if (!backendNodeId) throw new UploadNativeError('CDP_ERROR', '目标节点没有 backendNodeId');
  return { backendNodeId, node: final.node };
}

export async function locateNodeByPath(
  tabId: number,
  frame: { id: string; isRoot: boolean },
  path: UploadPierceStep[],
  context?: ToolExecutionContext,
): Promise<number> {
  return (await locateNode(tabId, frame, path, context)).backendNodeId;
}

/** 沿定位路径找到 file input，核对身份后返回 backendNodeId。 */
export async function locateFileInput(
  tabId: number,
  frame: { id: string; isRoot: boolean },
  path: UploadPierceStep[],
  fingerprint: UploadTargetFingerprint,
  context?: ToolExecutionContext,
): Promise<number> {
  const located = await locateNode(tabId, frame, path, context);
  const input = describeFileInput(located.node);
  if (!input.ok) throw new UploadNativeError('TARGET_MISMATCH', input.reason);
  if (!matchesFingerprint(input.attrs, fingerprint))
    throw new UploadNativeError(
      'TARGET_MISMATCH',
      '按 frame 与路径找到的 input 与目标控件属性不符（id/name/accept/multiple 不一致），已中止以免装错控件',
    );
  return located.backendNodeId;
}

/**
 * 按 backendNodeId 回读节点并确认它确实是 file input，返回其属性表。
 * 选择器事件 / 深搜给出的节点在装载前都要过这一道：页面可能在期间重渲染。
 */
export async function verifyFileInput(
  tabId: number,
  backendNodeId: number,
  context?: ToolExecutionContext,
): Promise<Record<string, string>> {
  let described: { node?: CdpNode } | undefined;
  try {
    described = await cdp<{ node: CdpNode }>(tabId, 'DOM.describeNode', { backendNodeId, depth: 0 }, context);
  } catch (error) {
    if (isTimeoutError(error)) throw error;
    throw new UploadNativeError('INPUT_NOT_LOCATABLE', `无法回读目标节点（${errorText(error)}）`);
  }
  const input = describeFileInput(described?.node);
  if (!input.ok) throw new UploadNativeError('TARGET_MISMATCH', input.reason);
  return input.attrs;
}

/** 目标子树（含封闭影子根、内嵌 frame 文档）内搜到的 file input。 */
export interface HiddenFileInput {
  backendNodeId: number;
  attrs: Record<string, string>;
}

export type HiddenInputSearch =
  | { found: HiddenFileInput[]; searched: boolean; error?: undefined }
  | { found: []; searched: false; error: string };

/**
 * 在目标节点的子树里搜索 file input——包括隔离世界**看不见**的封闭影子根
 * （扩展没有 dom 权限时 `chrome.dom.openOrClosedShadowRoot` 不存在，注入侧对
 * 封闭影子根是盲的；CDP 的 DOM 域不受此限）。
 *
 * 用途：封闭影子树包壳的上传组件（Web Component）把 input 藏得很深，注入侧
 * 只能看到宿主/容器。先在这里「不点击地」找 input：找到了就直接原生装载，
 * 既不必诱导点击，也不必退回合成事件。
 *
 * 只报告事实（找到 0 / 1 / 多个），不替调用方做选择——多个候选时由调用方
 * 走诱导路径让页面自己决定用哪个。
 */
export async function findFileInputWithin(
  tabId: number,
  backendNodeId: number,
  context?: ToolExecutionContext,
): Promise<HiddenInputSearch> {
  let described: { node?: CdpNode } | undefined;
  try {
    described = await cdp<{ node: CdpNode }>(
      tabId,
      'DOM.describeNode',
      { backendNodeId, depth: -1, pierce: true },
      context,
    );
  } catch (error) {
    if (isTimeoutError(error)) throw error;
    return { found: [], searched: false, error: errorText(error) };
  }
  const found: HiddenFileInput[] = [];
  const visit = (node: CdpNode | undefined, depth: number): void => {
    if (!node || depth > 64 || found.length > 16) return;
    const attrs = attributesToRecord(node.attributes);
    if (node.nodeName?.toUpperCase() === 'INPUT' && attrs.type?.toLowerCase() === 'file' && node.backendNodeId)
      found.push({ backendNodeId: node.backendNodeId, attrs });
    for (const child of node.children || []) visit(child, depth + 1);
    for (const shadowRoot of node.shadowRoots || []) visit(shadowRoot, depth + 1);
    if (node.contentDocument) visit(node.contentDocument, depth + 1);
  };
  visit(described?.node, 0);
  return { found, searched: true };
}

// ────────────────────────── 4. 装载与回读 ──────────────────────────

const readInputFiles = async (
  tabId: number,
  backendNodeId: number,
  context?: ToolExecutionContext,
): Promise<{ available: boolean; files?: ExpectedFile[] }> => {
  let resolved: { object?: { objectId?: string } } | undefined;
  try {
    resolved = await textCommand(
      tabId,
      'DOM.resolveNode',
      { backendNodeId, objectGroup: OBJECT_GROUP },
      undefined,
      context,
    );
  } catch {
    return { available: false };
  }
  const objectId = resolved?.object?.objectId;
  if (!objectId) return { available: false };
  try {
    const read = await textCommand<{ result?: { value?: { ok?: boolean; files?: ExpectedFile[] } } }>(
      tabId,
      'Runtime.callFunctionOn',
      { objectId, functionDeclaration: READ_INPUT_FILES, returnByValue: true },
      undefined,
      context,
    );
    const value = read?.result?.value;
    if (!value?.ok || !Array.isArray(value.files)) return { available: false };
    return { available: true, files: value.files };
  } catch {
    return { available: false };
  } finally {
    await textCommand(tabId, 'Runtime.releaseObjectGroup', { objectGroup: OBJECT_GROUP }, undefined, context).catch(
      () => undefined,
    );
  }
};

const filesMatch = (actual: ExpectedFile[] | undefined, expected: ExpectedFile[]): boolean =>
  !!actual &&
  actual.length === expected.length &&
  expected.every((file, index) => actual[index]?.name === file.name && actual[index]?.size === file.size);

const readbackOf = (actual: { available: boolean; files?: ExpectedFile[] }, expected: ExpectedFile[]): NativeReadback => {
  if (!actual.available) return 'unavailable';
  if (filesMatch(actual.files, expected)) return 'matched';
  return !actual.files?.length ? 'cleared_by_page' : 'changed_by_page';
};

/**
 * `DOM.setFileInputFiles` + 回读。
 *
 * 回读不是「成败判定」而是**如实转述**：命令成功即表示浏览器已把文件交给 input
 * 并派发了可信事件；此后页面清空 input 属于页面行为。只有命令本身没有确认
 * （超时）且回读也对不上时，才以 loaded=true 的错误上报不确定性。
 */
export async function setFilesNative(
  tabId: number,
  backendNodeId: number,
  paths: string[],
  expected: ExpectedFile[],
  context?: ToolExecutionContext,
): Promise<NativeLoadResult> {
  try {
    await textCommand(
      tabId,
      'DOM.setFileInputFiles',
      { files: paths, backendNodeId },
      undefined,
      context,
    );
  } catch (error) {
    const actual = await readInputFiles(tabId, backendNodeId, context);
    if (filesMatch(actual.files, expected)) {
      return { ok: true, backendNodeId, files: actual.files!, readback: 'matched' };
    }
    // 命令超时 = 文件可能已装载；命令明确报错（节点不存在 / 路径非法）= 未装载。
    if (isTimeoutError(error))
      throw new UploadNativeError(
        'LOAD_UNCONFIRMED',
        `DOM.setFileInputFiles 未在限定时间内返回，且 input 回读与期望不符（${JSON.stringify(actual.files ?? null)}）；文件可能已部分装载`,
        true,
      );
    return { ok: false, reason: `CDP_ERROR：DOM.setFileInputFiles 失败：${errorText(error)}` };
  }
  const actual = await readInputFiles(tabId, backendNodeId, context);
  return { ok: true, backendNodeId, files: actual.files ?? expected, readback: readbackOf(actual, expected) };
}

// ────────────────────────── 3. 文件选择器拦截与捕获 ──────────────────────────

export interface FileChooserEvent {
  /** CDP FrameId：包含该 input 的 frame */
  frameId?: string;
  mode?: string;
  /** 打开选择器的 input；经由 `<input type=file>` 之外的方式打开时缺省 */
  backendNodeId?: number;
}

/** 等待选择器事件的上限：点击 → 页面处理器 → 打开选择器，正常是几十毫秒级。 */
export const FILE_CHOOSER_WAIT_MS = 1_500;

/**
 * 文件选择器拦截器：装载期间任何被打开的原生对话框都不落到用户屏幕上，
 * 需要时代填文件，不需要时取消并补发 cancel 事件。
 */
export class FileChooserCapture {
  static async start(tabId: number, context?: ToolExecutionContext): Promise<FileChooserCapture> {
    const api = browserChrome(context).debugger;
    const events = api?.onEvent;
    if (!events || typeof events.addListener !== 'function')
      throw new UploadNativeError('DEBUGGER_UNAVAILABLE', '当前环境不能监听标签页的调试事件，无法捕获文件选择器');
    return new FileChooserCapture(tabId, context);
  }

  private openedEvent: FileChooserEvent | null = null;
  /** 已打开的选择器是否已被代填（代填过就不能再 cancel——那会给 input 补发一个 cancel 事件）。 */
  private fulfilled = false;
  private detached = false;
  private waiters = new Set<(event: FileChooserEvent | null) => void>();
  private armed = false;
  private readonly onEvent: (source: chrome.debugger.Debuggee, method: string, params?: unknown) => void;
  private readonly onDetach: (source: chrome.debugger.Debuggee) => void;

  private constructor(
    private readonly tabId: number,
    private readonly context?: ToolExecutionContext,
  ) {
    this.onEvent = (source, method, params) => {
      if (source?.tabId !== this.tabId || method !== 'Page.fileChooserOpened') return;
      const event = (params ?? {}) as FileChooserEvent;
      if (!this.openedEvent) this.openedEvent = event;
      for (const resolve of [...this.waiters]) resolve(event);
      this.waiters.clear();
    };
    this.onDetach = (source) => {
      if (source?.tabId === this.tabId) this.detached = true;
    };
    const api = browserChrome(context).debugger;
    api.onEvent.addListener(this.onEvent);
    if (typeof api.onDetach?.addListener === 'function') api.onDetach.addListener(this.onDetach);
  }

  /** 是否已收到过选择器事件（点击之后、等待之前到达的也算）。 */
  get opened(): FileChooserEvent | null {
    return this.openedEvent;
  }

  /** 调试会话是否被外部脱离——脱离后事件不再送达，不能再等。 */
  get isDetached(): boolean {
    return this.detached;
  }

  /** 声明已打开的选择器已由 setFileInputFiles 代填（收尾时不再对其补发 cancel）。 */
  markFulfilled(): void {
    this.fulfilled = true;
  }

  /** 开启拦截：此后原生文件对话框不再弹出，只发事件。 */
  async arm(): Promise<void> {
    await textCommand(this.tabId, 'Page.setInterceptFileChooserDialog', { enabled: true }, undefined, this.context);
    this.armed = true;
  }

  /** 等待选择器事件；超时或会话脱离返回 null。 */
  waitForOpened(timeoutMs: number): Promise<FileChooserEvent | null> {
    if (this.openedEvent) return Promise.resolve(this.openedEvent);
    if (this.detached) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = (event: FileChooserEvent | null) => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve(event);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      this.waiters.add(done);
    });
  }

  /** 取消一个已打开但不会被代填的选择器（给页面补发 cancel，恢复其初始状态）。 */
  async cancelPending(): Promise<void> {
    try {
      await textCommand(
        this.tabId,
        'Page.setInterceptFileChooserDialog',
        { enabled: true, cancel: true },
        undefined,
        this.context,
      );
    } catch {
      /* 会话已脱离：拦截状态随之失效 */
    }
  }

  /**
   * 收尾：撤销监听并关闭拦截。必须调用，否则页面此后无法再打开文件选择器。
   * 拦截期间打开过、但没有被代填的选择器先取消（给页面补发 cancel，恢复其
   * 初始状态），再关闭拦截。
   */
  async dispose(): Promise<void> {
    for (const resolve of [...this.waiters]) resolve(null);
    this.waiters.clear();
    const api = browserChrome(this.context).debugger;
    try {
      api.onEvent.removeListener(this.onEvent);
    } catch {
      /* 监听可能已随上下文失效 */
    }
    try {
      api.onDetach?.removeListener?.(this.onDetach);
    } catch {
      /* 同上 */
    }
    if (!this.armed) return;
    if (this.openedEvent && !this.fulfilled) await this.cancelPending();
    try {
      await textCommand(this.tabId, 'Page.setInterceptFileChooserDialog', { enabled: false }, undefined, this.context);
    } catch {
      /* 会话已脱离：拦截状态随调试会话分离自动失效 */
    }
  }
}

// ────────────────────────── 可信激活 ──────────────────────────

/** 对目标做一次真实用户等价的点击（可信鼠标事件，带用户激活）。 */
export async function activateTrusted(
  tabId: number,
  frameId: number,
  elementId: string,
  context?: ToolExecutionContext,
): Promise<void> {
  const geometry = await collectTrustedClickGeometry(tabId, frameId, elementId, context);
  if ('error' in geometry) throw new UploadNativeError('ACTIVATION_REFUSED', geometry.error);
  const refusal = describeTrustedClickRefusal(geometry);
  if (refusal) throw new UploadNativeError('ACTIVATION_REFUSED', refusal);
  try {
    await dispatchTrustedClick(tabId, geometry.topLevel.x, geometry.topLevel.y, context);
  } catch (error) {
    if (isTimeoutError(error)) throw error;
    throw new UploadNativeError('CDP_ERROR', `可信点击派发失败：${errorText(error)}`);
  }
}

/** 附加调试会话（原生通道的前置）；失败收敛为 DEBUGGER_UNAVAILABLE。 */
export async function attachDebugger(tabId: number, context?: ToolExecutionContext): Promise<void> {
  try {
    await textCommand(tabId, 'Page.getFrameTree', {}, 5000, context);
  } catch (error) {
    throw new UploadNativeError(
      'DEBUGGER_UNAVAILABLE',
      `无法附加页面调试会话（可能被 DevTools 等其它调试器占用）：${errorText(error)}`,
    );
  }
}
