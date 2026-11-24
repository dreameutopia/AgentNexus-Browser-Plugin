/**
 * browser_upload 契约与行为测试。
 *
 * 覆盖本工具承担的核心契约：
 *   1. Schema / 元数据：action 面（scan + set_files）、anyOf 必填矩阵、默认注入、
 *      审批门（requiresConfirm 总开关 + 动作级子集）、旧上传面防回潮；
 *   2. 描述面与提示词分区的关键事实（outcome 语义、原生/注入通道、落盘与隐私）；
 *   3. 注入荷载序列化自包含（闭包逃逸在注入时是 ReferenceError）；
 *   4. 目标判定荷载（隔离世界）：input / label / 子树内嵌 / 影子树 / 内嵌按钮
 *      代理面 / 拖放面 / 禁用 / 失效；诱导三相位的前后差分（懒创建 input、
 *      歧义、顶层弹层优先、新露出的拖放面、无结果）；
 *   5. 暂存层：文件名可落盘判定、下载条目状态机（完成 / 改名 / 取消 / 中断 /
 *      不安全 / 卡住 / 超时）、两条字节交付通路（离屏 blob URL、data URL 回退）；
 *   6. 原生通道机制：frame 映射的唯一性、DOM 域跨影子根定位与交叉核对、
 *      setFileInputFiles 回读语义、文件选择器拦截的收尾纪律；
 *   7. 宿主流程：scan 的分页与二次校验（隐藏 input 必须可交付）、set_files 的
 *      参数门 → 工作区预检 → 原生直达 → 诱导 → 注入回退，以及失败定性。
 *
 * 运行：node tests/tools/run.mjs（由 tools.test.ts 动态引入，chrome 全局桩已就位）
 */
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { browserUploadTool } from '../../tools/browser/upload-tool';
import {
  BROWSER_UPLOAD_TOOL_ID,
  BROWSER_UPLOAD_SYSTEM_PROMPT_SECTION,
} from '../../tools/browser/upload-contract';
import { CORE_SESSION_TOOL_IDS } from '../../utils/tools/tool-presets';
import { toolRegistry } from '../../tools/registry';
import { cdpSession } from '../../tools/browser/cdp-session';
import { elementScanPayload } from '../../tools/automation/shared/element-scan-payload';
import { validateElementReferences } from '../../tools/automation/shared/element-reference';
import { trustedClickGeometryPayload } from '../../tools/browser/trusted-click-geometry';
import { resolveUploadTargetPayload } from '../../tools/browser/upload-target-payload';
import { setFileInputPayload } from '../../tools/browser/set-file-input-payload';
import {
  cleanupTempFile,
  describeUnstageableFileName,
  materializeTempFile,
  UPLOAD_STAGING_DIR,
  type MaterializeResult,
} from '../../tools/browser/upload-staging';
import { UPLOAD_STAGING_CHANNEL, type UploadStagingReply } from '../../tools/browser/upload-staging-protocol';
import { attachUploadStagingHost } from '../../entrypoints/screen-share-offscreen/upload-staging-host';
import {
  FileChooserCapture,
  UploadNativeError,
  findFileInputWithin,
  locateFileInput,
  locateNodeByPath,
  resolveCdpFrameId,
  setFilesNative,
} from '../../tools/browser/upload-native';
import { chatDatabase } from '@/entrypoints/sidepanel/core/context/chat-database';
import type { InjectedPayload } from './injected-payload-audit';

type Check = (condition: boolean, label: string, detail?: unknown) => void;
type Eq = (actual: unknown, expected: unknown, label: string, detail?: unknown) => void;

const TAB = 41;
const CHAT = 'browser-upload-chat';
const PAGE_URL = 'https://upload.example/apply';
const CHILD_URL = 'https://upload.example/embed';
const EXTENSION_ID = 'agentnexus-upload-test';
const WIN_PATH = (name: string): string => `C:\\Users\\tester\\Downloads\\${name.replace(/\//g, '\\')}`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ══════════════════════════ 测试夹具 ══════════════════════════

type EventListenerLike = (source: { tabId: number }, method: string, params?: unknown) => void;
type DownloadMode = 'ok' | 'api-missing' | 'invalid-id' | 'rename' | 'cancel' | 'fail' | 'danger' | 'hang' | 'reject';

interface FakeDownloadItem {
  id: number;
  state: string;
  filename?: string;
  error?: string;
  danger?: string;
  exists?: boolean;
  bytesReceived?: number;
  byExtensionId?: string;
}

interface HarnessOptions {
  /** 按 frameId 给出各 frame 的 HTML（键 0 为主 frame） */
  frames?: Record<number, string>;
  downloads?: DownloadMode;
  /** chrome.offscreen 是否存在（存在则暂存优先走离屏 blob URL 通路） */
  offscreen?: boolean;
  /** chrome.debugger 是否存在 */
  debugger?: boolean;
  /** webNavigation.getAllFrames 的返回；undefined = API 不存在 */
  navigation?: Array<{ frameId: number; parentFrameId: number; url: string }>;
  /** Page.getFrameTree 的返回 */
  frameTree?: unknown;
}

const GLOBAL_KEYS = [
  'document', 'window', 'Node', 'Element', 'XPathResult', 'CSS', 'MouseEvent', 'Event',
  'getComputedStyle', 'DataTransfer', 'DragEvent', 'BroadcastChannel',
] as const;

class FakeDataTransfer {
  items = { add: (file: File): void => { this.list.push(file); } };
  dropEffect = 'none';
  private list: File[] = [];
  get files(): File[] { return this.list; }
}

/**
 * 进程内 BroadcastChannel 替身。不用 Node 自带的实现：它派发消息时用**全局**
 * Event / Blob 做 instanceof 校验，而本测试进程里其它用例会把全局换成 jsdom
 * 的实现，导致消息永远送不到。真实传输（Blob 经 BroadcastChannel 在 service
 * worker 与 offscreen 文档之间结构化克隆）由真实 Chromium 探针覆盖。
 */
class FakeBroadcastChannel {
  private static hubs = new Map<string, Set<FakeBroadcastChannel>>();
  private listeners = new Set<(event: { data: unknown }) => void>();
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(private readonly name: string) {
    const hub = FakeBroadcastChannel.hubs.get(name) ?? new Set();
    hub.add(this);
    FakeBroadcastChannel.hubs.set(name, hub);
  }
  postMessage(data: unknown): void {
    const payload = data;
    for (const peer of [...(FakeBroadcastChannel.hubs.get(this.name) ?? [])])
      if (peer !== this) queueMicrotask(() => peer.deliver(payload));
  }
  private deliver(data: unknown): void {
    this.onmessage?.({ data });
    for (const listener of [...this.listeners]) listener({ data });
  }
  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    if (type === 'message') this.listeners.add(listener);
  }
  close(): void {
    FakeBroadcastChannel.hubs.get(this.name)?.delete(this);
    this.listeners.clear();
    this.onmessage = null;
  }
}

/**
 * 一个可编程的浏览器替身：jsdom 充当各 frame 的页面，chrome.* 桩记录每一次调用，
 * CDP 的 DOM/Page/Runtime 命令按真实语义在 jsdom 上执行（querySelector、
 * describeNode、setFileInputFiles、callFunctionOn…），文件选择器事件与可信点击
 * 的「页面响应」由测试用例显式触发。
 */
function createHarness(options: HarnessOptions = {}) {
  const frameSpecs = Object.entries(options.frames ?? { 0: '<div>empty</div>' });
  const frames = new Map<number, JSDOM>();
  for (const [id, html] of frameSpecs)
    frames.set(Number(id), new JSDOM(`<!DOCTYPE html><body>${html}</body>`, {
      url: Number(id) === 0 ? PAGE_URL : CHILD_URL,
      pretendToBeVisual: true,
    }));
  const mainDoc = (): Document => frames.get(0)!.window.document;
  const savedChrome = (globalThis as Record<string, unknown>).chrome as Record<string, unknown> | undefined;
  const savedGlobals = GLOBAL_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const inlineHidden = (el: Element): boolean => {
    for (let node: Element | null = el; node; node = node.parentElement)
      if ((node as HTMLElement).style?.display === 'none') return true;
    return false;
  };
  const install = (dom: JSDOM | undefined): void => {
    if (!dom) return;
    const win = dom.window;
    if (!(win.Element.prototype as unknown as { __anxRect?: boolean }).__anxRect) {
      Object.defineProperty(win.Element.prototype, '__anxRect', { value: true });
      win.Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
        const hidden = this.hasAttribute('data-hidden') || inlineHidden(this);
        const [left, top, width, height] = (this.getAttribute('data-rect') || '10,10,120,30').split(',').map(Number);
        return {
          left: hidden ? 0 : left, top: hidden ? 0 : top, x: hidden ? 0 : left, y: hidden ? 0 : top,
          right: hidden ? 0 : left + width, bottom: hidden ? 0 : top + height,
          width: hidden ? 0 : width, height: hidden ? 0 : height, toJSON() {},
        } as DOMRect;
      };
      win.Element.prototype.getClientRects = function (this: Element): DOMRectList {
        return [this.getBoundingClientRect()] as unknown as DOMRectList;
      };
      (win.document as unknown as { elementFromPoint(x: number, y: number): Element | null }).elementFromPoint = (x, y) => {
        let hit: Element | null = null;
        for (const el of Array.from(win.document.querySelectorAll('[data-rect]'))) {
          const r = el.getBoundingClientRect();
          if (r.width && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) hit = el;
        }
        return hit;
      };
    }
    // DragEvent 必须继承**该 frame 自己的** Event：jsdom 的 dispatchEvent 只认同源事件对象
    const DragEventCtor = class extends win.Event {
      dataTransfer: unknown;
      constructor(type: string, init?: EventInit & { dataTransfer?: unknown }) {
        super(type, init);
        this.dataTransfer = init?.dataTransfer;
      }
    };
    Object.assign(globalThis, {
      document: win.document,
      window: win,
      Node: win.Node,
      Element: win.Element,
      XPathResult: win.XPathResult,
      CSS: { escape: (s: string): string => s.replace(/[^a-z0-9_-]/gi, (c) => '\\' + c) },
      MouseEvent: win.MouseEvent,
      Event: win.Event,
      getComputedStyle: win.getComputedStyle.bind(win),
      DataTransfer: FakeDataTransfer,
      DragEvent: DragEventCtor,
    });
  };
  const restore = (): void => {
    for (const [key, descriptor] of savedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  };
  /** 在某个 frame 的全局环境里同步执行（模拟注入到该 frame） */
  const inFrame = <T>(frameId: number, run: () => T): T => {
    install(frames.get(frameId));
    try {
      return run();
    } finally {
      restore();
    }
  };
  /** 同上，但荷载返回 Promise：全局环境保持到它 settle（与 chrome.scripting 的等待语义一致） */
  const inFrameAsync = async <T>(frameId: number, run: () => T | Promise<T>): Promise<T> => {
    install(frames.get(frameId));
    try {
      return await run();
    } finally {
      restore();
    }
  };
  const evaluatePayload = (func: InjectedPayload, args: unknown[]): unknown => (0, eval)(`(${func.toString()})`)(...args);

  const calls: Array<{ api: string; args: unknown[] }> = [];
  const note = (api: string, ...args: unknown[]): void => { calls.push({ api, args }); };
  const callsOf = (api: string): Array<{ args: unknown[] }> => calls.filter((c) => c.api === api);
  const injections: Array<{ func: string; args: unknown[]; target: Record<string, unknown> }> = [];
  const cdpLog: Array<{ method: string; params: Record<string, unknown> }> = [];
  const cdpOf = (method: string): Array<{ params: Record<string, unknown> }> => cdpLog.filter((c) => c.method === method);
  let cdpOverride: ((method: string, params: Record<string, unknown>) => unknown) | undefined;
  /** 可信点击的 mouseReleased 到达页面时的钩子（模拟页面对点击的响应） */
  let onMouseReleased: (() => void) | undefined;
  let interceptEnabled = false;
  let pendingChooser = false;
  /** 关闭拦截时仍未被代填的选择器次数——必须恒为 0（否则系统对话框漏到用户屏幕上） */
  const leakedDialogs: number[] = [];
  const nodeIds = new Map<object, number>();
  const objectsById = new Map<number, object>();
  let nextObjectId = 100;
  const idOf = (object: object): number => {
    let id = nodeIds.get(object);
    if (id === undefined) { id = nextObjectId++; nodeIds.set(object, id); objectsById.set(id, object); }
    return id;
  };
  const downloads = new Map<number, FakeDownloadItem>();
  /** 封闭影子根登记表：jsdom 里 element.shadowRoot 对封闭根返回 null，只有 CDP 替身看得见 */
  const closedRoots = new Map<Element, ShadowRoot>();
  const rootsOf = (el: Element): ShadowRoot[] => [
    ...(el.shadowRoot ? [el.shadowRoot] : []),
    ...(closedRoots.has(el) ? [closedRoots.get(el)!] : []),
  ];
  /** DOM.describeNode(depth:-1, pierce:true) 的子树描述（含影子根与子节点） */
  const describeTree = (object: object, depth: number): Record<string, unknown> => {
    const el = object as Element;
    return {
      nodeId: idOf(el),
      backendNodeId: idOf(el),
      nodeName: el.nodeName,
      attributes: Array.from(el.attributes ?? []).flatMap((attribute) => [attribute.name, attribute.value]),
      children: depth < 64 ? Array.from(el.children ?? []).map((child) => describeTree(child, depth + 1)) : [],
      shadowRoots: rootsOf(el).map((root) => ({ ...describeTree(root, depth + 1), shadowRootType: 'closed' })),
    };
  };
  /** 落盘文件的大小（按文件名）：DOM.setFileInputFiles 替身据此回读 */
  const stagedSizes = new Map<string, number>();
  const eventListeners = new Set<EventListenerLike>();

  const cdp = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    cdpLog.push({ method, params });
    const overridden = cdpOverride?.(method, params);
    if (overridden !== undefined) return overridden;
    switch (method) {
      case 'Page.getFrameTree':
        return options.frameTree ?? { frameTree: { frame: { id: 'ROOTFRAME', url: PAGE_URL } } };
      case 'DOM.getDocument': {
        const rootId = idOf(mainDoc());
        return { root: { nodeId: rootId, nodeName: '#document', nodeType: 9, backendNodeId: rootId } };
      }
      case 'DOM.getFrameOwner': {
        const owner = mainDoc().querySelector('iframe');
        const childId = [...frames.keys()].find((id) => id !== 0);
        if (!owner || childId === undefined) throw new Error('Frame not found');
        return { backendNodeId: idOf(owner) };
      }
      case 'DOM.querySelector': {
        const scope = objectsById.get(params.nodeId as number) as Element | Document | ShadowRoot | undefined;
        if (!scope) throw new Error(`No node with given id found (${JSON.stringify(params)})`);
        const found = scope.querySelector(String(params.selector));
        return { nodeId: found ? idOf(found) : 0 };
      }
      case 'DOM.describeNode': {
        const object = params.backendNodeId !== undefined
          ? objectsById.get(params.backendNodeId as number)
          : objectsById.get(params.nodeId as number);
        if (!object) throw new Error(`No node with given id found (${JSON.stringify(params)})`);
        if (params.depth === -1 && params.pierce)
          return { node: describeTree(object as Element, 0) };
        const el = object as Element;
        const childId = [...frames.keys()].find((id) => id !== 0);
        const contentDocument =
          el.localName === 'iframe' && childId !== undefined
            ? { nodeId: idOf(frames.get(childId)!.window.document), nodeType: 9 }
            : undefined;
        return {
          node: {
            nodeId: idOf(el),
            backendNodeId: idOf(el),
            nodeName: el.nodeName,
            attributes: Array.from(el.attributes ?? []).flatMap((attribute) => [attribute.name, attribute.value]),
            contentDocument,
            // 开放影子根 jsdom 可见；封闭影子根只有 CDP 域看得见（由用例经 closedRoots 登记）
            shadowRoots: [
              ...(el.shadowRoot ? [{ nodeId: idOf(el.shadowRoot), shadowRootType: 'open' }] : []),
              ...(closedRoots.has(el) ? [{ nodeId: idOf(closedRoots.get(el)!), shadowRootType: 'closed' }] : []),
            ],
          },
        };
      }
      case 'DOM.setFileInputFiles': {
        const el = objectsById.get(params.backendNodeId as number) as HTMLInputElement | undefined;
        if (!el) throw new Error('No node with given id found');
        // 真实浏览器在这里装载文件并派发可信的 input/change；替身只落 files 并派发 change。
        pendingChooser = false;
        const list = (params.files as string[]).map((file) => {
          const name = file.split(/[\\/]/).pop() as string;
          return { name, size: stagedSizes.get(name) ?? 0, type: '' };
        });
        Object.defineProperty(el, 'files', { configurable: true, get: () => list });
        el.dispatchEvent(new el.ownerDocument.defaultView!.Event('change', { bubbles: true }));
        return {};
      }
      case 'DOM.resolveNode': {
        const object = objectsById.get(params.backendNodeId as number);
        return { object: { objectId: object ? `obj-${idOf(object)}` : undefined } };
      }
      case 'Runtime.callFunctionOn': {
        const fn = (0, eval)(`(${params.functionDeclaration})`) as (this: unknown) => unknown;
        const target = objectsById.get(Number(String(params.objectId).replace('obj-', '')));
        return { result: { value: fn.call(target) } };
      }
      case 'Runtime.releaseObjectGroup':
        return {};
      case 'Page.setInterceptFileChooserDialog':
        if (params.enabled === true) interceptEnabled = true;
        // cancel:true 取消当前未被代填的选择器（并给页面补发 cancel 事件）
        if (params.cancel === true) pendingChooser = false;
        if (params.enabled !== true) {
          if (pendingChooser) leakedDialogs.push(cdpLog.length);
          interceptEnabled = false;
        }
        return {};
      case 'Input.dispatchMouseEvent':
        if (params.type === 'mouseReleased') onMouseReleased?.();
        return {};
      default:
        return {};
    }
  };

  const chromeStub: Record<string, unknown> = {
    ...(savedChrome ?? {}),
    runtime: {
      ...((savedChrome?.runtime as Record<string, unknown> | undefined) ?? {}),
      id: EXTENSION_ID,
      getURL: (path: string): string => `chrome-extension://${EXTENSION_ID}/${path}`,
    },
    tabs: {
      query: async () => [{ id: TAB, url: PAGE_URL, windowId: 1, status: 'complete' }],
      get: async (tabId: number) => {
        if (tabId !== TAB) throw new Error(`No tab with id: ${tabId}.`);
        return { id: TAB, url: PAGE_URL, windowId: 1, status: 'complete' };
      },
      update: async () => ({ id: TAB, url: PAGE_URL }),
    },
    windows: { update: async () => ({ id: 1 }) },
    scripting: {
      executeScript: async (script: { func: InjectedPayload; args?: unknown[]; target: Record<string, unknown> }) => {
        injections.push({ func: script.func.name, args: script.args ?? [], target: script.target });
        const ids = script.target.allFrames
          ? [...frames.keys()]
          : ((script.target.frameIds as number[] | undefined) ?? []);
        const rows = [];
        for (const frameId of ids) {
          if (!frames.has(frameId)) continue;
          rows.push({ frameId, result: inFrameAsync(frameId, () => evaluatePayload(script.func, script.args ?? []) as unknown) });
        }
        // 与 chrome.scripting 一致：荷载返回 Promise 时等它 settle 再回传
        return Promise.all(rows.map(async (row) => ({ frameId: row.frameId, result: await row.result })));
      },
    },
    downloads: undefined,
    webNavigation: options.navigation === undefined ? undefined : { getAllFrames: async () => options.navigation },
  };
  const downloadMode: DownloadMode = options.downloads ?? 'ok';
  if (downloadMode !== 'api-missing')
    chromeStub.downloads = {
      download: async (spec: { url: string; filename: string; saveAs?: boolean; conflictAction?: string }): Promise<number> => {
        note('downloads.download', spec);
        if (downloadMode === 'reject') throw new Error('Invalid filename');
        if (downloadMode === 'invalid-id') return undefined as unknown as number;
        const id = downloads.size + 1;
        const name = spec.filename.slice(UPLOAD_STAGING_DIR.length);
        // 用例可以预先声明某文件的真实字节数（回读校验用）；未声明的按 0 计
        if (!stagedSizes.has(name)) stagedSizes.set(name, 0);
        let item: FakeDownloadItem = {
          id, state: 'complete', filename: WIN_PATH(spec.filename), danger: 'safe', exists: true,
          bytesReceived: 1, byExtensionId: EXTENSION_ID,
        };
        if (downloadMode === 'rename') item = { ...item, filename: WIN_PATH('agentnexus-upload/resume (1).pdf') };
        if (downloadMode === 'cancel') item = { id, state: 'interrupted', error: 'USER_CANCELED', filename: '', exists: true };
        if (downloadMode === 'fail') item = { ...item, state: 'interrupted', error: 'FILE_FAILED' };
        if (downloadMode === 'danger') item = { ...item, danger: 'dangerous' };
        if (downloadMode === 'hang') item = { id, state: 'in_progress', exists: false, bytesReceived: 0 };
        downloads.set(id, item);
        return id;
      },
      search: async (query: { id?: number }): Promise<FakeDownloadItem[]> => {
        if (query.id === undefined) return [...downloads.values()];
        const item = downloads.get(query.id);
        return item ? [item] : [];
      },
      removeFile: async (id: number): Promise<void> => {
        if (!downloads.has(id)) throw new Error('Invalid downloadId');
        note('downloads.removeFile', id);
        downloads.delete(id);
      },
      erase: async (query: { id: number }): Promise<void> => { note('downloads.erase', query.id); },
      cancel: async (id: number): Promise<void> => { note('downloads.cancel', id); downloads.delete(id); },
    };
  if (options.debugger !== false)
    chromeStub.debugger = {
      attach: async (): Promise<void> => undefined,
      detach: async (): Promise<void> => undefined,
      onDetach: { addListener: (): void => undefined, removeListener: (): void => undefined },
      onEvent: {
        addListener: (listener: EventListenerLike): void => { eventListeners.add(listener); },
        removeListener: (listener: EventListenerLike): void => { eventListeners.delete(listener); },
      },
      sendCommand: (_target: { tabId: number }, method: string, params: Record<string, unknown> = {}): Promise<unknown> => cdp(method, params),
    };
  if (options.offscreen)
    chromeStub.offscreen = { createDocument: async (): Promise<void> => undefined, hasDocument: async (): Promise<boolean> => true };
  else delete chromeStub.offscreen;
  (globalThis as Record<string, unknown>).chrome = chromeStub;

  /** 让页面的选择器事件到达工具（模拟 Page.fileChooserOpened） */
  const emitChooser = (params: Record<string, unknown>): void => {
    pendingChooser = true;
    for (const listener of [...eventListeners]) listener({ tabId: TAB }, 'Page.fileChooserOpened', params);
  };
  return {
    frames, mainDoc, calls, callsOf, injections, cdpLog, cdpOf, note, inFrame, inFrameAsync, evaluatePayload,
    downloads, stagedSizes, leakedDialogs, eventListeners,
    interceptState: (): boolean => interceptEnabled,
    overrideCdp: (fn: (method: string, params: Record<string, unknown>) => unknown): void => { cdpOverride = fn; },
    setMouseReleased: (hook: () => void): void => { onMouseReleased = hook; },
    emitChooser,
    /** 模拟「选择器已被代填」对浏览器侧状态的影响（工具 normally 经 setFileInputFiles 完成） */
    clearPendingChooser: (): void => { pendingChooser = false; },
    /** CDP 替身里某元素的 backendNodeId（测试用例发出选择器事件时要用） */
    backendNodeIdOf: (el: Element): number => idOf(el),
    /** 登记一个封闭影子根：注入侧看不见，CDP DOM 域（替身）能看见 */
    registerClosedRoot: (host: Element, root: ShadowRoot): void => { closedRoots.set(host, root); },
    teardown: async (): Promise<void> => {
      (globalThis as Record<string, unknown>).chrome = savedChrome;
      await cdpSession.detachAll();
      restore();
      for (const dom of frames.values()) dom.window.close();
    },
  };
}
type Harness = ReturnType<typeof createHarness>;

const textOf = (result: { content?: Array<{ type: string; text?: string }> }): string => result.content?.[0]?.text ?? '';
const dataOf = (result: { data?: Record<string, unknown> }): Record<string, unknown> => result.data ?? {};
/** 让 jsdom 的 input.files 可写并捕获赋值（注入通道的 commit 靠它回读） */
function captureInputFiles(doc: Document, selector: string): { box: { current: unknown }; el: HTMLInputElement } {
  const el = doc.querySelector(selector) as HTMLInputElement;
  const box: { current: unknown } = { current: null };
  Object.defineProperty(el, 'files', { configurable: true, get: () => box.current, set: (value: unknown) => { box.current = value; } });
  return { box, el };
}

// ══════════════════════════ 测试主体 ══════════════════════════

export async function testBrowserUpload(check: Check, eq: Eq): Promise<void> {
  const schema = browserUploadTool.openaiSchema.function.parameters as {
    properties: Record<string, any>;
    required?: string[];
    additionalProperties?: boolean;
    anyOf?: Array<{ properties: any; required?: string[] }>;
  };
  const description = browserUploadTool.openaiSchema.function.description ?? '';

  // ── 1. Schema 与元数据契约 ───────────────────────────────────────
  eq(schema.properties.action.enum.slice().sort(), ['scan', 'set_files'].sort(), 'action 面 = scan（感知） + set_files（交互）');
  check((schema.required ?? []).includes('action'), 'action 必填');
  check(schema.additionalProperties === false, '拒绝未声明参数（防止跨 action 误传）');
  const scanBranch = schema.anyOf!.find((branch) => branch.properties.action.enum[0] === 'scan')!;
  const setBranch = schema.anyOf!.find((branch) => branch.properties.action.enum[0] === 'set_files')!;
  check(!!scanBranch && !(scanBranch.required ?? []).includes('elementId'), 'scan 不强制 elementId');
  eq(setBranch?.required, ['action', 'elementId', 'paths', 'description'], 'set_files 必带 action + elementId + paths + description');
  for (const key of ['elementId', 'paths', 'snapshotId', 'page', 'pageSize', 'regex', 'includeDetails', 'tabId', 'frameId', 'confirm', 'description'])
    check(key in schema.properties, `声明参数 ${key}`);
  eq(schema.properties.paths.maxItems, 5, 'paths 单次 1-5 个');
  eq(schema.properties.paths.uniqueItems, true, 'paths 不可重复（同一文件装两遍会被网站当成两个上传）');
  eq(schema.properties.pageSize.maximum, 40, 'pageSize 上限与 browser_observe 同源（40）');
  eq(schema.properties.frameId.type, 'integer', 'frameId 是整数（与运行时非负整数校验一致）');
  eq(schema.properties.frameId.minimum, 0, 'frameId 允许主文档 0');
  for (const fact of ['传输无大小上限', 'isTrusted', 'agentnexus-upload', 'confirm=true', '不写入磁盘', '装载成功 ≠ 业务接收', '系统文件选择器已被拦截'])
    check(description.includes(fact), `描述面覆盖关键事实：${fact}`);
  for (const item of ['files_set', 'files_dropped', 'not_dispatched', 'unknown', 'native', 'injected', 'cleared_by_page',
    'STALE_ELEMENT', 'INDUCE_INCONCLUSIVE', 'FILE_NOT_FOUND', 'FRAME_NOT_RESOLVED', 'snapshotId', 'multiple=false'])
    check(description.includes(item), `描述面覆盖：${item}`);

  // ── 2. 默认注入与审批门 ───────────────────────────────────────────
  check(CORE_SESSION_TOOL_IDS.includes(BROWSER_UPLOAD_TOOL_ID), 'browser_upload 是会话无条件注入的核心工具');
  check(!!toolRegistry.getTool(BROWSER_UPLOAD_TOOL_ID), 'browser_upload 在注册表中真实存在（提示词与工具面同源）');
  eq(browserUploadTool.metadata.requiresConfirm, true, 'requiresConfirm 是语义级审批的总开关——缺它 requiresConfirmActions 是死的');
  eq(browserUploadTool.metadata.requiresConfirmActions, ['set_files'], 'confirm 只对 set_files 生效（scan 纯盘点不拦）');
  eq(browserUploadTool.metadata.category, 'browser', '运行期分类 browser');
  eq(browserUploadTool.metadata.permissions, ['downloads', 'debugger', 'scripting'], '声明用到的扩展权限');
  check(browserUploadTool.metadata.noVisionRecapture !== true, '装载会推进页面状态 → 保持保守重拍（未豁免）');

  // ── 3. 旧上传面防回潮 ─────────────────────────────────────────────
  check(toolRegistry.getTool('file_uploader') === undefined, 'file_uploader 保持删除（回潮禁止）');
  check(toolRegistry.getTool('file_upload_getter') === undefined, 'file_upload_getter 保持删除（回潮禁止）');

  // ── 4. 提示词分区 ─────────────────────────────────────────────────
  check(
    BROWSER_UPLOAD_SYSTEM_PROMPT_SECTION.startsWith('<browser-upload>') &&
      BROWSER_UPLOAD_SYSTEM_PROMPT_SECTION.endsWith('</browser-upload>'),
    '系统提示词分区开闭标签成对',
  );
  for (const fact of ['装载成功 ≠ 业务接收', 'browser_interact 没有 set_files', 'confirm 为 true', '不落盘', '重新 scan', '原生'])
    check(BROWSER_UPLOAD_SYSTEM_PROMPT_SECTION.includes(fact), `提示词分区固化纪律：${fact}`);
  assert.doesNotMatch(
    BROWSER_UPLOAD_SYSTEM_PROMPT_SECTION,
    /confirm\s*[=:]\s*true/,
    '提示词分区不复述 confirm 审批策略（策略只在 CONFIRM_GUIDANCE 一处）',
  );

  // ── 5. 注入荷载自包含 ─────────────────────────────────────────────
  // 「序列化后能求值成函数」抓不到模块级引用（求值成功、调用才 ReferenceError）；
  // 自由标识符审计直接点名越界的名字。
  const MODULE_LEVEL_TRAP = '__module_level_constant__';
  const leakyPayload = (): string => MODULE_LEVEL_TRAP;
  const { assertSelfContained, freeIdentifiersOf } = await import('./injected-payload-audit');
  eq(freeIdentifiersOf(leakyPayload), ['MODULE_LEVEL_TRAP'], '审计自检：引用模块级常量的荷载会被点名');
  const cleanPayload = () => {
    class Inner {}
    const helper = (value: unknown): number => Number(value);
    interface Local { ok: boolean }
    const local: Local = { ok: true };
    const { ok } = local;
    return { inner: new Inner(), value: helper(ok), label: (() => { outer: for (;;) break outer; })() };
  };
  eq(freeIdentifiersOf(cleanPayload), ['Number'], '审计自检：函数内声明的类/辅助函数/解构/标签都算已声明，只有全局内建是自由的');
  eq(freeIdentifiersOf((root: unknown) => ({ a: 1, b: (root as { x?: number }).x, d: [1].length })), [], '审计自检：属性名/类型标注/局部变量不算自由标识符');
  assertSelfContained(check, resolveUploadTargetPayload, '目标判定荷载');
  assertSelfContained(check, setFileInputPayload, '装载荷载');
  assertSelfContained(check, elementScanPayload, '元素扫描荷载（uploads 模式所在的共享荷载）');
  assertSelfContained(check, validateElementReferences, '引用二次校验荷载');
  assertSelfContained(check, trustedClickGeometryPayload, '可信点击几何荷载');

  await testTargetPayload(check, eq);
  await testStaging(check, eq);
  await testNativeMechanics(check, eq);
  await testToolFlows(check, eq);
}

// ══════════════════════════ 4. 目标判定荷载 ══════════════════════════

const TARGET_HTML = [
  '<input type="file" id="self" accept=".pdf" multiple data-rect="10,10,100,30">',
  '<label for="lbl" id="lblLabel" data-rect="10,50,100,30">Upload your ID</label>',
  '<input type="file" id="lbl" style="display:none">',
  '<div id="shellBox" data-rect="10,90,100,60"><span>Drop files</span><input type="file" id="nested" style="display:none"></div>',
  '<div id="zone" class="dropzone" data-rect="10,160,100,60"><span>Drop here</span></div>',
  '<div id="pick" role="button" tabindex="0" data-rect="10,230,100,30">选择文件</div>',
  '<div id="dropWithBtn" class="dropzone" data-rect="10,270,100,60">拖拽到此处<button id="innerPick" data-rect="20,280,80,30">选择文件</button></div>',
  '<input type="file" id="disabledUp" disabled data-rect="10,340,100,30">',
  '<div id="wc"></div>',
  '<button id="lazyBtn" data-rect="10,380,100,30">添加附件</button>',
  '<button id="deadBtn" data-rect="10,420,100,30">点击没有反应</button>',
].join('');

async function testTargetPayload(check: Check, eq: Eq): Promise<void> {
  const harness = createHarness({ frames: { 0: TARGET_HTML } });
  try {
    const doc = harness.mainDoc();
    const win = harness.frames.get(0)!.window;
    const registry = (): any => (doc as any).__agentNexusReferences;
    harness.inFrame(0, () => harness.evaluatePayload(elementScanPayload, ['uploads', '', '', TAB, '', '']));
    const idOf = (element: Element): string => harness.inFrame(0, () => registry().register(element)) as string;
    const elOf = (id: unknown): Element | null => harness.inFrame(0, () => registry().resolve(id)) as Element | null;
    const resolve = (phase: string, elementId: string, token = 'tok-00000001'): Promise<Record<string, any>> =>
      harness.inFrameAsync(0, () => harness.evaluatePayload(resolveUploadTargetPayload, [phase, elementId, token]) as Record<string, any>);
    const dom = (selector: string): Element => doc.querySelector(selector)!;

    // resolve：input 自身 → 带定位路径与属性指纹
    const selfId = idOf(dom('#self'));
    const self = await resolve('resolve', selfId);
    eq(self.kind, 'input', '目标自身是 file input → 落点 input');
    check(self.kind === 'input' && self.inputElementId === selfId, '落点引用就是目标本身');
    eq(self.kind === 'input' && self.fingerprint, { id: 'self', name: '', multiple: true, accept: '.pdf' }, '属性指纹（供原生通道交叉核对）');
    eq(self.kind === 'input' && self.path, [{ selector: '#self', shadow: false }], '主文档定位路径');
    check(self.kind === 'input' && self.activationElementId === undefined, '没有 label 时不给代理面');

    // resolve：含 input 的壳 → 壳内的 input
    const shell = await resolve('resolve', idOf(dom('#shellBox')));
    check(shell.kind === 'input' && elOf(shell.inputElementId) === dom('#nested'), '子树内唯一包含的 input 成为落点');
    eq(shell.kind === 'input' && shell.path, [{ selector: '#nested', shadow: false }], 'input 有文档内唯一 id 时定位路径就是它自身');

    // resolve：label → 关联的 input，并把它自己作为可信点击的代理面
    const viaLabel = await resolve('resolve', idOf(dom('#lblLabel')));
    check(viaLabel.kind === 'input' && elOf(viaLabel.inputElementId) === dom('#lbl'), 'label[for] 解析到关联的 file input');
    check(
      viaLabel.kind === 'input' && viaLabel.activationElementId !== undefined &&
        elOf(viaLabel.activationElementId) === dom('#lblLabel'),
      '已渲染的 label 作为代理面引用返回（原生通道的可信点击落点）',
    );

    // resolve：纯拖放面 / 可点击面 / 内嵌按钮
    const zoneId = idOf(dom('#zone'));
    const zone = await resolve('resolve', zoneId);
    check(zone.kind === 'drop' && zone.dropElementId === zoneId, '不可点击的拖放面 → 落点 drop');
    const pickId = idOf(dom('#pick'));
    const pick = await resolve('resolve', pickId);
    check(pick.kind === 'activatable' && pick.activationElementId === pickId, '可点击且无 input → 落点 activatable，点目标自身');
    const compound = await resolve('resolve', idOf(dom('#dropWithBtn')));
    check(
      compound.kind === 'activatable' && compound.activationElementId !== undefined &&
        elOf(compound.activationElementId) === dom('#innerPick'),
      '拖放区里内嵌「选择文件」按钮 → 点击落点是那个按钮（而不是盲点容器）',
    );

    // resolve：禁用 / 失效
    const disabled = await resolve('resolve', idOf(dom('#disabledUp')));
    check(!disabled.ok && disabled.code === 'TARGET_DISABLED', '禁用的上传控件明确拒绝（不装载、不点击）', disabled);
    const stale = await resolve('resolve', 'anx:41:deadbeefdeadbeefdeadbeefdeadbeef:999');
    check(!stale.ok && stale.code === 'STALE_ELEMENT', '失效引用报 STALE_ELEMENT');

    // 影子树：定位路径逐级穿越影子根，原生通道（DOM 域）据此能找到封闭/开放影子树里的 input
    const wcRoot = dom('#wc').attachShadow({ mode: 'open' });
    wcRoot.innerHTML = '<input type="file" id="wcUp" style="display:none"><button id="wcPick">选择文件</button>';
    const wcUp = wcRoot.querySelector('#wcUp') as HTMLInputElement;
    const shadow = await resolve('resolve', idOf(wcUp));
    eq(
      shadow.kind === 'input' && shadow.path,
      [{ selector: '#wc', shadow: false }, { selector: '#wcUp', shadow: true }],
      '影子树内 input 的定位路径：先到宿主，再进入影子根',
    );
    const shadowButton = await resolve('resolve', idOf(wcRoot.querySelector('#wcPick')!));
    check(shadowButton.kind === 'input' && elOf(shadowButton.inputElementId) === wcUp, '影子树内与 input 相邻的按钮归属到该 input');

    // arm → collect：懒创建（点击之后才挂出来的 input）
    const lazyId = idOf(dom('#lazyBtn'));
    check((await resolve('resolve', lazyId)).kind === 'activatable', '点击前：按钮暂无 input');
    eq((await resolve('arm', lazyId, 'tok-lazy-0001')).kind, 'armed', 'arm 记录点击前快照');
    const lazyInput = doc.createElement('input');
    lazyInput.type = 'file';
    lazyInput.id = 'lazyUp';
    doc.body.append(lazyInput);
    const collected = await resolve('collect', lazyId, 'tok-lazy-0001');
    check(collected.kind === 'input' && elOf(collected.inputElementId) === lazyInput, 'collect 认领点击之后才出现的 input');
    lazyInput.remove();

    // arm → collect：令牌不匹配（并发操作覆盖了页面侧状态）
    await resolve('arm', lazyId, 'tok-alpha-0001');
    const lost = await resolve('collect', lazyId, 'tok-beta-00002');
    check(!lost.ok && lost.code === 'INDUCTION_STATE_LOST', '快照与本次操作不匹配时拒绝，不猜');

    // arm → collect：新出现多个 input 且都不在顶层弹层 → 歧义
    const deadId = idOf(dom('#deadBtn'));
    await resolve('arm', deadId, 'tok-many-00001');
    const extraA = doc.createElement('input');
    extraA.type = 'file';
    const extraB = doc.createElement('input');
    extraB.type = 'file';
    doc.body.append(extraA, extraB);
    const ambiguous = await resolve('collect', deadId, 'tok-many-00001');
    check(!ambiguous.ok && ambiguous.code === 'AMBIGUOUS_TARGET', '点击后新增多个 input 且无法唯一化 → 明确报歧义', ambiguous);
    extraA.remove();
    extraB.remove();

    // arm → collect：多个新 input 里唯一位于顶层弹层内的那个胜出
    await resolve('arm', deadId, 'tok-layer-0001');
    const dialog = doc.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.innerHTML = '<input type="file" id="dlgUp">';
    const background = doc.createElement('input');
    background.type = 'file';
    background.id = 'bgUp';
    doc.body.append(dialog, background);
    const layered = await resolve('collect', deadId, 'tok-layer-0001');
    check(layered.kind === 'input' && elOf(layered.inputElementId) === dialog.querySelector('#dlgUp'), '新 input 里的顶层弹层成员被认领');
    dialog.remove();
    background.remove();

    // arm → collect：没有新 input，但露出了拖放面
    await resolve('arm', deadId, 'tok-zone-00001');
    const newZone = doc.createElement('div');
    newZone.className = 'dropzone';
    newZone.id = 'newZone';
    newZone.setAttribute('data-rect', '10,500,100,40');
    doc.body.append(newZone);
    const zoned = await resolve('collect', deadId, 'tok-zone-00001');
    check(zoned.kind === 'drop' && zoned.dropElementId !== undefined && elOf(zoned.dropElementId) === newZone, '点击后新露出的拖放面成为拖放落点');
    newZone.remove();

    // arm → collect：什么都没出现
    await resolve('arm', deadId, 'tok-none-00001');
    eq((await resolve('collect', deadId, 'tok-none-00001')).kind, 'none', '点击后没有任何可装载控件 → 如实返回 none');

    // click：合成点击按真实鼠标序列派发
    const fired: string[] = [];
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
      dom('#deadBtn').addEventListener(type, () => fired.push(type));
    eq((await resolve('click', deadId, 'tok-click-0001')).kind, 'clicked', '合成点击已派发');
    check(
      JSON.stringify(fired.filter((type) => !type.startsWith('pointer'))) === JSON.stringify(['mousedown', 'mouseup', 'click']) &&
        fired.indexOf('click') === fired.length - 1,
      '合成点击按 mousedown → mouseup → click 的顺序（pointer 事件可用时同样成对）',
      fired,
    );
    void win;
  } finally {
    await harness.teardown();
  }
}

// ══════════════════════════ 5. 暂存层 ══════════════════════════

async function testStaging(check: Check, eq: Eq): Promise<void> {
  // 文件名能否原样落盘
  eq(describeUnstageableFileName('resume.pdf'), null, '常规文件名可原样落盘');
  eq(describeUnstageableFileName('中文 简历-张三 (1).docx'), null, '中文 / 空格 / 括号 / 连字符都可原样落盘');
  eq(describeUnstageableFileName('my-report_v2.final.tar.gz'), null, '多段扩展名可原样落盘');
  for (const [name, why] of [
    ['', '空'], ['a:b?.pdf', '非法字符'], ['.hidden.pdf', '以 . 开头'], ['name.', '以 . 结尾'],
    ['name ', '以空格结尾'], ['CON.pdf', '保留设备名'], ['com1', '保留设备名'], ['x.lnk', '.lnk'], ['..', '路径别名'],
  ] as Array<[string, string]>)
    check(describeUnstageableFileName(name) !== null, `不能原样落盘的文件名被识别：${why}（${JSON.stringify(name)}）`);

  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const future = (): number => Date.now() + 8_000;

  // 不可落盘的文件名：不触碰 chrome.downloads
  {
    const harness = createHarness();
    try {
      const result = await materializeTempFile(bytes, 'CON.pdf', future());
      check(!result.ok && result.code === 'FILE_NAME_UNSTAGEABLE', '不可落盘的文件名直接拒绝', result);
      eq(harness.callsOf('downloads.download').length, 0, '拒绝发生在调用 chrome.downloads 之前');
    } finally { await harness.teardown(); }
  }
  // chrome.downloads 不存在
  {
    const harness = createHarness({ downloads: 'api-missing' });
    try {
      const result = await materializeTempFile(bytes, 'resume.pdf', future());
      check(!result.ok && result.code === 'STAGING_UNAVAILABLE', '没有 chrome.downloads 时如实报不可用', result);
    } finally { await harness.teardown(); }
  }
  // data URL 回退通路（没有离屏宿主）
  {
    const harness = createHarness();
    try {
      const result = (await materializeTempFile(bytes, 'resume.pdf', future())) as Extract<MaterializeResult, { ok: true }>;
      check(result.ok && result.route === 'data-url', '离屏宿主不可用时走 data URL 回退', result);
      const spec = harness.callsOf('downloads.download')[0].args[0] as { url: string; filename: string; saveAs: boolean; conflictAction: string };
      eq(spec.filename, 'agentnexus-upload/resume.pdf', '落在下载目录的暂存子目录，文件名原样保留');
      check(spec.saveAs === false && spec.conflictAction === 'uniquify', '不弹保存对话框；撞名不覆盖');
      check(spec.url.startsWith('data:application/octet-stream;base64,'), 'data URL 恒用 octet-stream（其它类型会让浏览器改写扩展名）', spec.url.slice(0, 48));
      eq(Array.from(Buffer.from(spec.url.split(',')[1], 'base64')), Array.from(bytes), 'data URL 携带的字节与原文件一致');
      eq(result.temp.path, WIN_PATH('agentnexus-upload/resume.pdf'), '返回磁盘绝对路径');
      await cleanupTempFile(result.temp.downloadId);
      eq(harness.callsOf('downloads.removeFile').length, 1, 'cleanupTempFile 删除磁盘文件');
      eq(harness.callsOf('downloads.erase').length, 1, 'cleanupTempFile 清除下载历史');
      await cleanupTempFile(result.temp.downloadId);
      check(harness.callsOf('downloads.removeFile').length === 1, 'cleanupTempFile 对已清理的条目幂等（不抛错）');
    } finally { await harness.teardown(); }
  }
  // 下载条目状态机
  const cases: Array<[DownloadMode, string, string]> = [
    ['rename', 'STAGED_NAME_MISMATCH', '落盘文件名被改写 → 不使用该临时文件'],
    ['cancel', 'STAGING_PROMPT_LIKELY', '刚发起就被取消且没有文件名 → 大概率卡在「逐文件询问」'],
    ['fail', 'STAGING_FAILED', '写入中断'],
    ['danger', 'STAGING_BLOCKED', '被浏览器标记为不安全'],
    ['invalid-id', 'STAGING_FAILED', 'chrome.downloads 没有返回有效条目'],
    ['reject', 'STAGING_FAILED', 'chrome.downloads 直接拒绝'],
  ];
  for (const [mode, code, label] of cases) {
    const harness = createHarness({ downloads: mode });
    try {
      const result = await materializeTempFile(bytes, 'resume.pdf', future());
      check(!result.ok && result.code === code, `${label} → ${code}`, result);
      if (code !== 'STAGING_FAILED' || mode === 'fail')
        check(harness.callsOf('downloads.erase').length === 1, `${label}：下载条目已从历史中清除`);
    } finally { await harness.teardown(); }
  }
  // 卡在 in_progress：到期限即撤销并删除
  {
    const harness = createHarness({ downloads: 'hang' });
    try {
      const result = await materializeTempFile(bytes, 'resume.pdf', Date.now() + 250);
      check(!result.ok && result.code === 'TIMEOUT', '迟迟不落盘 → 到期限报 TIMEOUT', result);
      eq(harness.callsOf('downloads.cancel').length, 1, '超时后撤销下载');
      eq(harness.callsOf('downloads.erase').length, 1, '超时后清除条目');
    } finally { await harness.teardown(); }
  }
  // 超过 data URL 回退上限且没有离屏宿主
  {
    const harness = createHarness();
    try {
      const big = new Uint8Array(17 * 1024 * 1024);
      const result = await materializeTempFile(big, 'big.bin', future());
      check(!result.ok && result.code === 'STAGING_UNAVAILABLE', '超过 data URL 回退上限时如实报不可用', result);
      eq(harness.callsOf('downloads.download').length, 0, '不做内存硬扛');
    } finally { await harness.teardown(); }
  }
  // 离屏 blob URL 通路：宿主协议 + 字节交付路径（零 base64）
  {
    // 用进程内 BroadcastChannel 替身（见 FakeBroadcastChannel 的说明）
    const savedChannel = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
    Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, writable: true, value: FakeBroadcastChannel });
    const harness = createHarness({ offscreen: true });
    const hostChannel = new BroadcastChannel(UPLOAD_STAGING_CHANNEL);
    const disposeHost = attachUploadStagingHost(hostChannel);
    const probe = new BroadcastChannel(UPLOAD_STAGING_CHANNEL);
    const replies: UploadStagingReply[] = [];
    probe.onmessage = (event) => { replies.push(event.data as UploadStagingReply); };
    try {
      const result = (await materializeTempFile(new Uint8Array(20 * 1024 * 1024), 'big.bin', future())) as Extract<MaterializeResult, { ok: true }>;
      check(result.ok && result.route === 'offscreen-blob', '离屏宿主在场时走 blob URL 通路（不受 data URL 上限约束）', result);
      const spec = harness.callsOf('downloads.download')[0]?.args[0] as { url: string } | undefined;
      check(!!spec && spec.url.startsWith('blob:'), '下载的是离屏宿主签发的 blob URL', spec?.url.slice(0, 40));
      if (spec?.url) {
        // 下载结束后 URL 已被释放：宿主不再认它
        probe.postMessage({ id: 4242, op: 'release', url: spec.url });
        await sleep(50);
        const released = replies.find((reply) => reply.id === 4242);
        check(released !== undefined && !released.ok, '下载结束后 blob URL 已释放（宿主不再认它）', released);
      }
      // 协议防御：非协议消息 / 未知 URL 都得到带原因的应答
      probe.postMessage({ id: 4243, op: 'teleport' });
      probe.postMessage({ id: 4244 });
      probe.postMessage({ id: 4245, op: 'create', blob: 'not a blob' });
      await sleep(50);
      check(replies.some((reply) => reply.id === 4243 && !reply.ok), '未知操作得到 ok:false 应答');
      check(replies.some((reply) => reply.id === 4244 && !reply.ok), '缺字段的请求得到 ok:false 应答');
      check(replies.some((reply) => reply.id === 4245 && !reply.ok), 'blob 字段不是 Blob 的请求被拒绝');
      // 宿主卸载即回收：卸载后不再应答
      disposeHost();
      const before = replies.length;
      probe.postMessage({ id: 4246, op: 'teleport' });
      await sleep(50);
      eq(replies.length, before, '宿主卸载后信道关闭，不再应答');
    } finally {
      disposeHost();
      hostChannel.close();
      probe.close();
      await harness.teardown();
      if (savedChannel) Object.defineProperty(globalThis, 'BroadcastChannel', savedChannel);
      else delete (globalThis as Record<string, unknown>).BroadcastChannel;
    }
  }
}

// ══════════════════════════ 6. 原生通道机制 ══════════════════════════

async function testNativeMechanics(check: Check, eq: Eq): Promise<void> {
  const nav = [
    { frameId: 0, parentFrameId: -1, url: PAGE_URL },
    { frameId: 7, parentFrameId: 0, url: `${CHILD_URL}#section` },
  ];
  const tree = {
    frameTree: {
      frame: { id: 'ROOTFRAME', url: PAGE_URL },
      childFrames: [{ frame: { id: 'CHILD7', parentId: 'ROOTFRAME', url: CHILD_URL } }],
    },
  };
  {
    const harness = createHarness({ navigation: nav, frameTree: tree });
    try {
      eq(await resolveCdpFrameId(TAB, 0), { id: 'ROOTFRAME', isRoot: true }, '主 frame 直接取根');
      eq(await resolveCdpFrameId(TAB, 7), { id: 'CHILD7', isRoot: false }, '子 frame 按 URL 链映射到 CDP FrameId（fragment 不参与比较）');
      await assert.rejects(
        () => resolveCdpFrameId(TAB, 9),
        (error: unknown) => error instanceof UploadNativeError && error.code === 'FRAME_UNREACHABLE',
        '不在页面 frame 清单里的 frameId → FRAME_UNREACHABLE',
      );
    } finally { await harness.teardown(); }
  }
  {
    const twin = [
      { frameId: 0, parentFrameId: -1, url: PAGE_URL },
      { frameId: 7, parentFrameId: 0, url: CHILD_URL },
      { frameId: 8, parentFrameId: 0, url: CHILD_URL },
    ];
    const twinTree = {
      frameTree: {
        frame: { id: 'R', url: PAGE_URL },
        childFrames: [
          { frame: { id: 'A', parentId: 'R', url: CHILD_URL } },
          { frame: { id: 'B', parentId: 'R', url: CHILD_URL } },
        ],
      },
    };
    const harness = createHarness({ navigation: twin, frameTree: twinTree });
    try {
      await assert.rejects(
        () => resolveCdpFrameId(TAB, 7),
        (error: unknown) => error instanceof UploadNativeError && error.code === 'FRAME_UNREACHABLE' && /2 个/.test(error.message),
        'URL 链不唯一（同 URL 的兄弟 iframe）→ 拒绝而不是猜',
      );
    } finally { await harness.teardown(); }
  }
  {
    const harness = createHarness();
    try {
      await assert.rejects(
        () => resolveCdpFrameId(TAB, 7),
        (error: unknown) => error instanceof UploadNativeError && error.code === 'FRAME_UNREACHABLE',
        '无法枚举页面 frame 时子 frame 不可达',
      );
    } finally { await harness.teardown(); }
  }

  // DOM 域定位 + setFileInputFiles 回读
  const harness = createHarness({
    frames: {
      0: [
        '<input type="file" id="cv" accept=".pdf" data-rect="10,10,100,30">',
        '<input type="file" id="other" multiple data-rect="10,50,100,30">',
        '<div id="plain" data-rect="10,90,100,30">not an input</div>',
        '<div id="host"></div>',
        '<iframe src="/embed" data-rect="10,130,300,200"></iframe>',
      ].join(''),
      1: '<input type="file" id="childUp" style="display:none">',
    },
    navigation: nav,
    frameTree: tree,
  });
  try {
    const doc = harness.mainDoc();
    const shadow = doc.getElementById('host')!.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<input type="file" id="shadowUp" style="display:none">';
    const fingerprint = { id: 'cv', name: '', multiple: false, accept: '.pdf' };
    const direct = await locateFileInput(TAB, { id: 'ROOTFRAME', isRoot: true }, [{ selector: '#cv', shadow: false }], fingerprint);
    eq(direct, harness.backendNodeIdOf(doc.getElementById('cv')!), '主 frame：按路径定位到目标 input');
    const pierced = await locateFileInput(
      TAB,
      { id: 'ROOTFRAME', isRoot: true },
      [{ selector: '#host', shadow: false }, { selector: '#shadowUp', shadow: true }],
      { id: 'shadowUp', name: '', multiple: false, accept: '' },
    );
    eq(pierced, harness.backendNodeIdOf(shadow.querySelector('#shadowUp')!), '影子树：定位路径逐级穿过影子根');
    const child = await locateFileInput(
      TAB,
      { id: 'CHILD7', isRoot: false },
      [{ selector: '#childUp', shadow: false }],
      { id: 'childUp', name: '', multiple: false, accept: '' },
    );
    eq(child, harness.backendNodeIdOf(harness.frames.get(1)!.window.document.getElementById('childUp')!), '子 frame：经 frame 宿主 → 文档 → 选择器定位');
    check(harness.cdpOf('DOM.getFrameOwner').length === 1, '子 frame 定位走 DOM.getFrameOwner');
    await assert.rejects(
      () => locateFileInput(TAB, { id: 'ROOTFRAME', isRoot: true }, [{ selector: '#cv', shadow: false }], { ...fingerprint, multiple: true }),
      (error: unknown) => error instanceof UploadNativeError && error.code === 'TARGET_MISMATCH',
      '找到的节点属性与目标不符 → TARGET_MISMATCH（宁可不装也不装错）',
    );
    await assert.rejects(
      () => locateFileInput(TAB, { id: 'ROOTFRAME', isRoot: true }, [{ selector: '#missing', shadow: false }], fingerprint),
      (error: unknown) => error instanceof UploadNativeError && error.code === 'INPUT_NOT_LOCATABLE',
      '路径未命中 → INPUT_NOT_LOCATABLE',
    );
    await assert.rejects(
      () => locateFileInput(TAB, { id: 'ROOTFRAME', isRoot: true }, [{ selector: '#plain', shadow: false }], { id: 'plain', name: '', multiple: false, accept: '' }),
      (error: unknown) => error instanceof UploadNativeError && error.code === 'TARGET_MISMATCH',
      '路径指向的不是 file input → TARGET_MISMATCH',
    );

    // 深搜：目标子树（含封闭影子根）内的 file input。扩展没有 dom 权限时注入侧对
    // 封闭影子根是盲的，只有 CDP 的 DOM 域能看见。
    const closedHost = doc.createElement('div');
    closedHost.id = 'closedHost';
    const closedRoot = closedHost.attachShadow({ mode: 'closed' });
    closedRoot.innerHTML = '<section><input type="file" id="deepUp" style="display:none"><button type="button">选择文件</button></section>';
    doc.body.append(closedHost);
    harness.registerClosedRoot(closedHost, closedRoot);
    eq(closedHost.shadowRoot, null, '前置：隔离世界对封闭影子根是盲的');
    const hostNode = await locateNodeByPath(TAB, { id: 'ROOTFRAME', isRoot: true }, [{ selector: '#closedHost', shadow: false }], undefined);
    const unique = await findFileInputWithin(TAB, hostNode, undefined);
    eq(unique.found.length, 1, '深搜：封闭影子根里藏着的 input 被找到');
    eq(unique.found[0]?.attrs.id, 'deepUp', '带回节点属性（装载前核对 multiple 用）');
    eq(unique.found[0]?.backendNodeId, harness.backendNodeIdOf(closedRoot.querySelector('#deepUp')!), 'backendNodeId 可直接用于 setFileInputFiles');
    const none = await findFileInputWithin(TAB, harness.backendNodeIdOf(doc.getElementById('plain')!), undefined);
    eq(none.found.length, 0, '子树里没有 file input 时如实返回空');
    const nested = doc.createElement('inner-upload');
    closedRoot.append(nested);
    const nestedRoot = nested.attachShadow({ mode: 'closed' });
    nestedRoot.innerHTML = '<input type="file" id="nestedUp">';
    harness.registerClosedRoot(nested, nestedRoot);
    const several = await findFileInputWithin(TAB, hostNode, undefined);
    eq(several.found.length, 2, '多层嵌套的封闭影子根里的 input 都能搜到');
    harness.overrideCdp((method) => {
      if (method === 'DOM.describeNode') throw new Error('boom');
      return undefined;
    });
    const failedSearch = await findFileInputWithin(TAB, hostNode, undefined);
    check(!failedSearch.searched && !!failedSearch.error, '搜索失败如实报告（不冒充「没有 input」）', failedSearch);
    harness.overrideCdp(() => undefined);

    // setFileInputFiles：命令成功即装载；回读只如实转述
    const cvId = harness.backendNodeIdOf(doc.getElementById('cv')!);
    harness.stagedSizes.set('resume.pdf', 8);
    const loaded = await setFilesNative(TAB, cvId, ['C:\\tmp\\agentnexus-upload\\resume.pdf'], [{ name: 'resume.pdf', size: 8 }]);
    check(loaded.ok && loaded.readback === 'matched' && loaded.files[0]?.name === 'resume.pdf', '装载后回读一致', loaded);
    // 页面在 change 里清空 input：属「已消费」，不是失败
    doc.getElementById('cv')!.addEventListener('change', () => {
      Object.defineProperty(doc.getElementById('cv'), 'files', { configurable: true, get: () => [] });
    });
    const cleared = await setFilesNative(TAB, cvId, ['C:\\tmp\\agentnexus-upload\\resume.pdf'], [{ name: 'resume.pdf', size: 8 }]);
    check(cleared.ok && cleared.readback === 'cleared_by_page', '页面读取后清空 input → readback=cleared_by_page，仍是成功', cleared);
    // 命令明确失败且回读对不上 → 未装载，可回退
    harness.overrideCdp((method) => {
      if (method === 'DOM.setFileInputFiles') throw new Error('No node with given id found');
      return undefined;
    });
    const failed = await setFilesNative(TAB, harness.backendNodeIdOf(doc.getElementById('other')!), ['C:\\tmp\\x.pdf'], [{ name: 'x.pdf', size: 3 }]);
    check(!failed.ok && /CDP_ERROR/.test(failed.reason), '命令明确失败 → 未装载（可安全回退）', failed);
    // 命令超时且回读不符 → 可能已装载，不得回退
    harness.overrideCdp((method) => {
      if (method === 'DOM.setFileInputFiles') throw new Error('TIMEOUT：DOM.setFileInputFiles');
      return undefined;
    });
    await assert.rejects(
      () => setFilesNative(TAB, harness.backendNodeIdOf(doc.getElementById('other')!), ['C:\\tmp\\x.pdf'], [{ name: 'x.pdf', size: 3 }]),
      (error: unknown) => error instanceof UploadNativeError && error.code === 'LOAD_UNCONFIRMED' && error.loaded === true,
      '命令超时且回读不符 → LOAD_UNCONFIRMED（loaded=true，调用方不得回退重装）',
    );
    harness.overrideCdp(() => undefined);
  } finally { await harness.teardown(); }

  // 文件选择器拦截的收尾纪律
  {
    const harness = createHarness();
    try {
      const capture = await FileChooserCapture.start(TAB);
      await capture.arm();
      eq(harness.interceptState(), true, 'arm 之后原生文件对话框不再弹出');
      harness.emitChooser({ frameId: 'ROOTFRAME', mode: 'selectSingle', backendNodeId: 4242 });
      eq(await capture.waitForOpened(100), { frameId: 'ROOTFRAME', mode: 'selectSingle', backendNodeId: 4242 }, '已到达的事件立即可取');
      capture.markFulfilled();
      harness.clearPendingChooser();
      await capture.dispose();
      eq(harness.interceptState(), false, 'dispose 关闭拦截');
      eq(harness.cdpOf('Page.setInterceptFileChooserDialog').length, 2, '代填过的选择器不再补发 cancel');
      eq(harness.eventListeners.size, 0, 'dispose 撤销事件监听');
      eq(harness.leakedDialogs.length, 0, '没有选择器漏到用户屏幕上');

      const abandoned = await FileChooserCapture.start(TAB);
      await abandoned.arm();
      eq(await abandoned.waitForOpened(30), null, '没有事件时等待到期返回 null');
      harness.emitChooser({ frameId: 'ROOTFRAME', mode: 'selectSingle', backendNodeId: 1 });
      await abandoned.dispose();
      eq(
        harness.cdpOf('Page.setInterceptFileChooserDialog').slice(-2).map((call) => call.params),
        [{ enabled: true, cancel: true }, { enabled: false }],
        '打开过但未代填的选择器：先 cancel（给页面补发 cancel 事件）再关闭拦截',
      );
      eq(harness.leakedDialogs.length, 0, '未代填的选择器同样不漏到用户屏幕上');
    } finally { await harness.teardown(); }
  }
  {
    const harness = createHarness({ debugger: false });
    try {
      await assert.rejects(
        () => FileChooserCapture.start(TAB),
        (error: unknown) => error instanceof UploadNativeError && error.code === 'DEBUGGER_UNAVAILABLE',
        '拿不到调试事件时不能启动选择器捕获',
      );
    } finally { await harness.teardown(); }
  }
}

// ══════════════════════════ 7. 宿主流程 ══════════════════════════

type ToolResultLike = { success: boolean; error?: string; message?: string; data?: Record<string, unknown>; content?: Array<{ type: string; text?: string }> };

const RESUME_BYTES = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const PHOTO_BYTES = new Uint8Array([9, 10]);

async function seedWorkspace(): Promise<void> {
  await chatDatabase.createSession({
    chatId: CHAT, title: 'browser upload', createdAt: 1, updatedAt: 1,
    messageCount: 0, lastMessagePreview: '', agentName: '',
  });
  await chatDatabase.updateWorkspace(CHAT, () => ({
    result: null,
    snapshot: {
      revision: crypto.randomUUID(),
      entries: [
        { path: 'inputs', blob: null },
        { path: 'inputs/resume.pdf', blob: new Blob([RESUME_BYTES], { type: 'application/pdf' }), mode: 0o644, mtime: 1_700_000_000_000 },
        { path: 'inputs/photo.png', blob: new Blob([PHOTO_BYTES], { type: 'image/png' }), mode: 0o644, mtime: 1_700_000_001_000 },
        { path: 'inputs/empty.txt', blob: new Blob([], { type: 'text/plain' }), mode: 0o644, mtime: 1_700_000_002_000 },
        { path: 'inputs/folder', blob: null },
      ],
    },
  }));
}

async function scanRows(harness: Harness): Promise<{ result: ToolResultLike; data: Record<string, any>; elOf: (id: string) => Element | null; idFor: (selector: string, root?: Document | ShadowRoot) => string }> {
  const result = await browserUploadTool.execute({ action: 'scan' }) as ToolResultLike;
  const doc = harness.mainDoc();
  const elOf = (id: string): Element | null => harness.inFrame(0, () => (doc as any).__agentNexusReferences.resolve(id)) as Element | null;
  const idFor = (selector: string, root: Document | ShadowRoot = doc): string => {
    const element = root.querySelector(selector);
    if (!element) throw new Error(`missing fixture ${selector}`);
    for (const row of (result.data?.details as Array<{ elementId: string }> | undefined) ?? [])
      if (elOf(row.elementId) === element) return row.elementId;
    throw new Error(`no scan row for ${selector}: ${JSON.stringify(result.data?.elements)}`);
  };
  return { result, data: result.data ?? {}, elOf, idFor };
}

async function testToolFlows(check: Check, eq: Eq): Promise<void> {
  await seedWorkspace();
  const context = { chatId: CHAT };
  const setFiles = (args: Record<string, unknown>, ctx: unknown = context): Promise<ToolResultLike> =>
    browserUploadTool.execute({ action: 'set_files', description: '把简历上传到招聘网站', ...args } as never, ctx as never) as Promise<ToolResultLike>;

  // ── 参数门：形态错误在触碰浏览器与工作区之前拦下 ──
  {
    const harness = createHarness();
    try {
      const cases: Array<[Record<string, unknown>, unknown, string]> = [
        [{ elementId: 'anx:41:abc:1', paths: ['inputs/resume.pdf'], description: '  ' }, context, '缺 description'],
        [{ elementId: 'not-a-reference', paths: ['inputs/resume.pdf'] }, context, 'elementId 形态错误'],
        [{ elementId: 'anx:41:abc:1', paths: [] }, context, '空 paths'],
        [{ elementId: 'anx:41:abc:1', paths: ['inputs/resume.pdf', 'inputs/resume.pdf'] }, context, '重复路径'],
        [{ elementId: 'anx:41:abc:1', paths: ['inputs/resume.pdf', 42] }, context, 'paths 含非字符串'],
        [{ elementId: 'anx:41:abc:1', paths: ['inputs/resume.pdf'], frameId: -1 }, context, '负 frameId'],
        [{ elementId: 'anx:41:abc:1', paths: ['inputs/resume.pdf'], paths2: 'x' }, context, '未声明参数'],
        [{ elementId: 'anx:41:abc:1', paths: ['inputs/resume.pdf'] }, {}, '缺少会话工作区上下文'],
      ];
      for (const [args, ctx, label] of cases) {
        const rejected = await setFiles(args, ctx);
        check(!rejected.success, `${label}：被拒绝`);
        eq(rejected.data?.outcome, 'not_dispatched', `${label}：明确告知未装载`);
        eq(rejected.data?.errorKind, 'INVALID_ARGUMENT', `${label}：可直接修正的参数错误`);
      }
      eq(harness.injections.length, 0, '参数错误不访问页面');
      eq(harness.calls.length, 0, '参数错误不触碰下载等浏览器能力');
    } finally { await harness.teardown(); }
  }

  // ── 工作区预检：路径问题先于任何页面交互暴露 ──
  {
    const harness = createHarness({ frames: { 0: '<input type="file" id="cv" style="display:none">' } });
    try {
      const { idFor } = await scanRows(harness);
      const cvId = idFor('#cv');
      const scans = harness.injections.length;
      const missing = await setFiles({ elementId: cvId, paths: ['inputs/nope.pdf'] });
      check(!missing.success && /FILE_NOT_FOUND/.test(missing.error ?? ''), '不存在的文件报 FILE_NOT_FOUND', missing.error);
      eq(missing.data?.cause, { errorCode: 'FILE_NOT_FOUND', phase: 'workspace' }, '错误码与阶段结构化返回');
      check(/file_util\(action="list"\)/.test(missing.error ?? ''), '给出可执行的下一步');
      const folder = await setFiles({ elementId: cvId, paths: ['inputs/folder'] });
      check(folder.data?.cause !== undefined && (folder.data.cause as any).errorCode === 'INVALID_PATH', '目录不是文件 → INVALID_PATH');
      const padded = await setFiles({ elementId: cvId, paths: [' inputs/resume.pdf'] });
      check(padded.data?.cause !== undefined && (padded.data.cause as any).errorCode === 'INVALID_PATH', '路径带首尾空白 → INVALID_PATH（与 file_util 同一套校验）');
      const traversal = await setFiles({ elementId: cvId, paths: ['../secrets.pdf'] });
      check(traversal.data?.cause !== undefined && (traversal.data.cause as any).errorCode === 'INVALID_PATH', '目录穿越 → INVALID_PATH');
      eq(harness.injections.length, scans, '预检失败不产生任何页面注入');
      eq(harness.callsOf('downloads.download').length, 0, '预检失败不落任何临时文件');
    } finally { await harness.teardown(); }
  }

  // ── scan：隐藏 input 必须可交付（盘点只核对引用身份，不按可见性判死）──
  {
    const harness = createHarness({
      frames: {
        0: [
          '<input type="file" id="cv" accept=".pdf,.doc" style="display:none">',
          '<label for="avatar" data-rect="10,60,120,30">上传头像</label><input type="file" id="avatar" data-rect="10,60,120,30" multiple>',
          '<div class="dropzone" id="zone" data-rect="10,100,200,80">拖放文件到这里</div>',
        ].join(''),
        7: '<input type="file" id="childUp" style="display:none" disabled>',
      },
      navigation: [{ frameId: 0, parentFrameId: -1, url: PAGE_URL }, { frameId: 7, parentFrameId: 0, url: CHILD_URL }],
    });
    try {
      const { result, data, elOf, idFor } = await scanRows(harness);
      check(result.success, 'scan 成功', result.error);
      eq(data.totalElements, 4, '跨 frame 收集：主 frame 3 处 + 子 frame 1 处');
      const lines = String(data.elements).split('\n');
      eq(lines.length, 4, '每处上传面一行');
      const cvRow = data.details.find((row: any) => elOf(row.elementId) === harness.mainDoc().getElementById('cv'));
      check(cvRow !== undefined, '隐藏的 file input 出现在交付结果里（真实二次校验下不因不可见被判死）', data.elements);
      eq(cvRow?.accept, '.pdf,.doc', 'details 透传 accept');
      eq(cvRow?.visible, false, 'details 标注未渲染');
      const cvLine = lines.find((line) => line.includes(idFor('#cv')));
      check(!!cvLine && cvLine.includes('[input_file]') && cvLine.includes('隐藏') && cvLine.includes('accept=.pdf,.doc'), '行内给出类型 / 隐藏 / accept / 凭证', cvLine);
      const childRow = data.details.find((row: any) => row.frameId === 7);
      eq(childRow?.disabled, true, '子 frame 里被禁用的控件如实标注 disabled');
      eq((data.details as any[]).find((row) => elOf(row.elementId) === harness.mainDoc().getElementById('avatar'))?.multiple, true, 'details 透传 multiple');
      eq(data.nextPage, null, '不足一页时 nextPage=null');
      eq(data.snapshotId !== undefined, true, '返回冻结快照 ID');
      eq(data.tabId, TAB, '固定已解析的标签页');

      // 空结果
      const empty = createHarness({ frames: { 0: '<button id="save">保存</button>' } });
      try {
        const scanned = await browserUploadTool.execute({ action: 'scan' }) as ToolResultLike;
        check(scanned.success && scanned.data?.elements === '_No upload controls found_', '没有上传控件时如实返回空结果');
        check(/scan/.test(String(scanned.data?.hint)), '空结果附带 situational 提示');
      } finally { await empty.teardown(); }
    } finally { await harness.teardown(); }
  }

  // ── scan：分页与快照契约 ──
  {
    const many = Array.from({ length: 45 }, (_, index) => `<input type="file" id="f${index}" name="f${index}" style="display:none">`).join('');
    const harness = createHarness({ frames: { 0: many } });
    try {
      const first = await browserUploadTool.execute({ action: 'scan' }) as ToolResultLike;
      const firstData = first.data as Record<string, any>;
      eq(firstData.totalElements, 45, '全部 45 处上传面进入快照');
      eq(String(firstData.elements).split('\n').length, 40, '首页 40 条');
      eq(firstData.nextPage, 2, '给出 nextPage');
      const second = await browserUploadTool.execute({ action: 'scan', snapshotId: firstData.snapshotId, page: 2 }) as ToolResultLike;
      eq(String(second.data?.elements).split('\n').length, 5, '续读返回余下 5 条');
      eq(second.data?.nextPage, null, '最后一页 nextPage=null');
      eq(second.data?.snapshotReused, true, '续读标记为复用快照');
      const beyond = await browserUploadTool.execute({ action: 'scan', snapshotId: firstData.snapshotId, page: 3 }) as ToolResultLike;
      check(!beyond.success && /PAGE_OUT_OF_RANGE/.test(beyond.error ?? ''), '越界明确报错，不重复返回最后一页');
      const mismatch = await browserUploadTool.execute({ action: 'scan', snapshotId: firstData.snapshotId, page: 2, regex: 'f1' }) as ToolResultLike;
      check(!mismatch.success && /QUERY_MISMATCH/.test(mismatch.error ?? ''), '续读时改变过滤条件报 QUERY_MISMATCH');
      const fresh = await browserUploadTool.execute({ action: 'scan', page: 2 }) as ToolResultLike;
      check(!fresh.success && /snapshotId/.test(fresh.error ?? ''), '新查询必须从 page=1 开始');
      const filtered = await browserUploadTool.execute({ action: 'scan', regex: 'f4[0-2]' }) as ToolResultLike;
      eq((filtered.data as Record<string, any>)?.totalHits, 3, 'regex 命中计数');
      eq((filtered.data as Record<string, any>)?.filtered, true, '标记为过滤查询');
      const hitLines = String(filtered.data?.elements).split('\n');
      eq(hitLines.length, 40, '过滤查询同样按页交付（首页 40 条）');
      eq(hitLines.filter((line) => line.endsWith(' ✓')).length, 3, '命中行带 ✓ 标记');
      check(
        hitLines.slice(0, 3).every((line) => line.endsWith(' ✓')) && hitLines.slice(3).every((line) => !line.endsWith(' ✓')),
        '命中行置顶，未命中的候选排在其后',
        hitLines.slice(0, 4),
      );
      const noDetails = await browserUploadTool.execute({ action: 'scan', includeDetails: false, pageSize: 5 }) as ToolResultLike;
      check(noDetails.data?.details === undefined && String(noDetails.data?.elements).split('\n').length === 5, 'includeDetails=false 省略 details；pageSize 生效');
      for (const [args, label] of [
        [{ page: 0 }, 'page 非正'], [{ pageSize: 41 }, 'pageSize 超上限'], [{ regex: '(' }, 'regex 语法错误'],
        [{ frameId: 1.5 }, 'frameId 非整数'], [{ unknown: 1 }, '未声明参数'], [{ includeDetails: 'yes' }, 'includeDetails 非布尔'],
      ] as Array<[Record<string, unknown>, string]>) {
        const rejected = await browserUploadTool.execute({ action: 'scan', ...args } as never) as ToolResultLike;
        check(!rejected.success && /INVALID_ARGUMENT/.test(rejected.error ?? ''), `scan 参数门：${label}`);
      }
      const scoped = await browserUploadTool.execute({ action: 'scan', frameId: 99 }) as ToolResultLike;
      check(!scoped.success && /FRAME_NOT_FOUND/.test(scoped.error ?? ''), '限定不存在的 frame → FRAME_NOT_FOUND');
    } finally { await harness.teardown(); }
  }

  // ── set_files：原生直达（主 frame 的隐藏 input）──
  {
    const harness = createHarness({ frames: { 0: '<div class="upload-card"><input type="file" id="cv" style="display:none"></div>' } });
    try {
      const { idFor } = await scanRows(harness);
      const cvId = idFor('#cv');
      const injectedBefore = harness.injections.length;
      harness.stagedSizes.set('resume.pdf', RESUME_BYTES.length);
      const result = await setFiles({ elementId: cvId, paths: ['inputs/resume.pdf'] });
      check(result.success, '原生直达装载成功', result.error);
      const data = result.data ?? {};
      eq(data.outcome, 'files_set', 'outcome=files_set');
      eq(data.method, 'native', '走的是浏览器原生通道');
      eq(data.nativeEvents, true, '事件由浏览器派发（可信）');
      eq(
        (data.files as Array<{ name: string; size: number }> | undefined)?.map((file) => [file.name, file.size]),
        [['resume.pdf', 8]],
        '回读的文件名与字节数',
      );
      eq(data.readback, 'matched', '回读一致');
      eq((data.target as any)?.induced, false, '目标是既有 input，未经诱导');
      const setCalls = harness.cdpOf('DOM.setFileInputFiles');
      eq(setCalls.length, 1, '恰好一次 setFileInputFiles');
      eq(setCalls[0].params.files, [WIN_PATH('agentnexus-upload/resume.pdf')], '装载的是暂存文件的绝对路径，文件名与工作区文件一致');
      eq(harness.callsOf('downloads.download').length, 1, '只为一个文件落了一次临时文件');
      eq(harness.callsOf('downloads.removeFile').length, 1, '装载后临时文件已删除');
      eq(harness.callsOf('downloads.erase').length, 1, '装载后下载条目已清除');
      eq(harness.cdpOf('Page.setInterceptFileChooserDialog').length, 0, '直达路径不触碰文件选择器拦截');
      check(
        harness.injections.slice(injectedBefore).every((call) => call.func !== 'setFileInputPayload'),
        '原生成功时不再走注入通道（不会二次装载）',
      );
      check(/原生装载/.test(textOf(result)), '成功文案说明走的是原生装载');

      // 多文件 + 空 input.files 被页面读取后清空 → 仍如实报成功
      const multi = await setFiles({ elementId: cvId, paths: ['inputs/resume.pdf', 'inputs/photo.png', 'inputs/empty.txt'] });
      check(!multi.success && /INVALID_TARGET/.test(multi.error ?? '') && /多选/.test(multi.error ?? ''), 'multiple=false 的 input 传多个文件 → INVALID_TARGET', multi.error);
      eq(multi.data?.outcome, 'not_dispatched', '未装载');
      eq(harness.callsOf('downloads.download').length, 1, '多选校验先于落盘');
    } finally { await harness.teardown(); }
  }

  // ── set_files：子 frame 里的隐藏 input（frame 映射 + DOM.getFrameOwner）──
  {
    const harness = createHarness({
      frames: {
        0: '<iframe src="/embed" data-rect="10,10,300,200"></iframe>',
        7: '<input type="file" id="childUp" style="display:none">',
      },
      navigation: [{ frameId: 0, parentFrameId: -1, url: PAGE_URL }, { frameId: 7, parentFrameId: 0, url: CHILD_URL }],
      frameTree: {
        frameTree: {
          frame: { id: 'ROOTFRAME', url: PAGE_URL },
          childFrames: [{ frame: { id: 'CHILD7', parentId: 'ROOTFRAME', url: CHILD_URL } }],
        },
      },
    });
    try {
      await scanRows(harness);
      harness.stagedSizes.set('photo.png', PHOTO_BYTES.length);
      const scanned = await browserUploadTool.execute({ action: 'scan' }) as ToolResultLike;
      const childRow = (scanned.data?.details as any[]).find((row) => row.frameId === 7);
      check(!!childRow, '子 frame 的上传面出现在 scan 结果里');
      const loaded = await setFiles({ elementId: childRow.elementId, paths: ['inputs/photo.png'] });
      check(loaded.success, '子 frame 里的隐藏 input 也能原生装载（省略 frameId 时按凭证自动定位）', loaded.error);
      eq(loaded.data?.method, 'native', '子 frame 走原生通道');
      eq((loaded.data?.target as any)?.frameId, 7, '结果标注真实 frame');
      eq(harness.cdpOf('DOM.getFrameOwner').length, 1, '经 frame 宿主进入子 frame 文档');
      eq(harness.cdpOf('DOM.setFileInputFiles')[0].params.files, [WIN_PATH('agentnexus-upload/photo.png')], '装载的是 photo.png 的暂存路径');
    } finally { await harness.teardown(); }
  }

  // ── set_files：原生不可用时回退注入 ──
  {
    const harness = createHarness({ frames: { 0: '<input type="file" id="cv" multiple style="display:none">' }, downloads: 'api-missing' });
    try {
      const { idFor } = await scanRows(harness);
      const { box } = captureInputFiles(harness.mainDoc(), '#cv');
      const result = await setFiles({ elementId: idFor('#cv'), paths: ['inputs/resume.pdf', 'inputs/photo.png'] });
      check(result.success, '没有下载能力时经注入通道装载成功', result.error);
      eq(result.data?.outcome, 'files_set', 'outcome=files_set');
      eq(result.data?.method, 'injected', '走的是注入通道');
      check(/STAGING_UNAVAILABLE/.test(String(result.data?.nativeFallbackReason)), '如实说明为何没用原生通道', result.data?.nativeFallbackReason);
      const files = box.current as Array<{ name: string; size: number; type: string; lastModified: number }>;
      eq(files.map((file) => [file.name, file.size, file.type]), [['resume.pdf', 8, 'application/pdf'], ['photo.png', 2, 'image/png']], 'input.files 收到工作区文件的原始字节、名字与 MIME');
      eq(files[0]?.lastModified, 1_700_000_000_000, 'File.lastModified 沿用工作区条目的修改时间（不是组装时刻）');
      const loader = harness.injections.filter((call) => call.func === 'setFileInputPayload');
      eq(loader.map((call) => call.args[0]), ['append', 'append', 'commit'], '分块传输后一次性提交；空文件没有字节块');
      eq(loader.at(-1)?.args[0], 'commit', '最后一步是 commit');
      check(!(harness.mainDoc().defaultView as any).__anxUploadBuffers, '装载后页面侧暂存已清空');
      eq(harness.cdpOf('DOM.setFileInputFiles').length, 0, '没有落盘文件就不会调用 setFileInputFiles');
    } finally { await harness.teardown(); }
  }

  // ── set_files：隐私敏感（confirm=true）固定走内存通道 ──
  {
    const harness = createHarness({ frames: { 0: '<input type="file" id="cv" style="display:none">' } });
    try {
      const { idFor } = await scanRows(harness);
      const { box } = captureInputFiles(harness.mainDoc(), '#cv');
      const result = await setFiles({ elementId: idFor('#cv'), paths: ['inputs/resume.pdf'], confirm: true });
      check(result.success && result.data?.method === 'injected', 'confirm=true 时走注入通道', result);
      eq(harness.callsOf('downloads.download').length, 0, '隐私敏感：文件不写入下载目录');
      eq(harness.cdpLog.length, 0, '隐私敏感：不触碰调试会话');
      check(/PRIVACY_NO_DISK/.test(String(result.data?.nativeFallbackReason)), '结果里说明不落盘的原因');
      eq((box.current as unknown[]).length, 1, '文件确实交给了 input');
    } finally { await harness.teardown(); }
  }

  // ── set_files：纯拖放面 ──
  {
    const harness = createHarness({ frames: { 0: '<div class="dropzone" id="zone" data-rect="10,10,200,80">拖放文件到这里</div>' } });
    const events: string[] = [];
    harness.mainDoc().getElementById('zone')!.addEventListener('drop', () => undefined);
    try {
      const zone = harness.mainDoc().getElementById('zone')!;
      for (const type of ['dragenter', 'dragover', 'drop', 'dragleave'])
        zone.addEventListener(type, (event) => events.push(`${event.type}:${event.isTrusted}`));
      const { idFor } = await scanRows(harness);
      eq(harness.injections.some((call) => call.func === 'elementScanPayload'), true, 'scan 已执行');
      const result = await setFiles({ elementId: idFor('#zone'), paths: ['inputs/photo.png'] });
      check(result.success, '拖放装载成功', result.error);
      eq(result.data?.outcome, 'files_dropped', 'outcome=files_dropped');
      eq(result.data?.method, 'injected', '拖放只有注入通道');
      eq((result.data?.target as any)?.kind, 'dropzone', '结果标注落点是拖放面');
      eq(events, ['dragenter:false', 'dragover:false', 'drop:false'], '按真实拖放顺序派发（合成事件，isTrusted=false）');
      eq(harness.callsOf('downloads.download').length, 0, '拖放不需要落盘');
    } finally { await harness.teardown(); }
  }

  // ── set_files：诱导（按钮 / 可点击壳且暂无 input）──
  const INDUCE_HTML = '<div id="pick" role="button" tabindex="0" data-rect="10,10,160,30">选择文件</div><div id="dead" role="button" tabindex="0" data-rect="10,60,160,30">点击没有反应</div>';
  {
    // ① 点击后页面自己打开文件选择器 → 事件直接给出 input，原生代填。
    //    页面用的是 detached 的临时 input（rc-upload 一类组件的典型做法）：它不在
    //    DOM 里，任何选择器都找不到——只有选择器事件能指到它。
    const harness = createHarness({ frames: { 0: INDUCE_HTML } });
    try {
      const { idFor } = await scanRows(harness);
      const transient = harness.mainDoc().createElement('input') as HTMLInputElement;
      transient.type = 'file';
      harness.stagedSizes.set('resume.pdf', RESUME_BYTES.length);
      harness.setMouseReleased(() => harness.emitChooser({
        frameId: 'ROOTFRAME', mode: 'selectSingle', backendNodeId: harness.backendNodeIdOf(transient),
      }));
      const result = await setFiles({ elementId: idFor('#pick'), paths: ['inputs/resume.pdf'] });
      check(result.success, '可信点击 → 页面打开选择器 → 原生代填', result.error);
      eq(result.data?.method, 'native', '走原生通道');
      eq((result.data?.target as any)?.induced, true, '结果标注为诱导装载');
      eq(harness.cdpOf('Input.dispatchMouseEvent').map((call) => call.params.type), ['mouseMoved', 'mousePressed', 'mouseReleased'], '派发的是可信鼠标点击（move → press → release）');
      eq(
        harness.cdpOf('Page.setInterceptFileChooserDialog').map((call) => call.params.enabled),
        [true, false],
        '装载期间拦截开启，结束即关闭',
      );
      eq(harness.leakedDialogs.length, 0, '系统文件对话框没有漏到用户屏幕上');
      eq(harness.eventListeners.size, 0, '事件监听已撤销');
      eq(harness.cdpOf('DOM.setFileInputFiles').length, 1, '代填一次');
    } finally { await harness.teardown(); }
  }
  {
    // ② 没有选择器，但点击让页面挂出了 input（懒创建）→ 差分认领 → 原生直达
    const harness = createHarness({ frames: { 0: INDUCE_HTML } });
    try {
      const { idFor } = await scanRows(harness);
      const doc = harness.mainDoc();
      harness.setMouseReleased(() => {
        const input = doc.createElement('input');
        input.type = 'file';
        input.id = 'lazyUp';
        doc.body.append(input);
      });
      const result = await setFiles({ elementId: idFor('#pick'), paths: ['inputs/resume.pdf'] });
      check(result.success, '点击后新出现的 input 被认领并原生装载', result.error);
      eq(result.data?.method, 'native', '走原生通道');
      eq((result.data?.target as any)?.induced, true, '结果标注为诱导装载');
      eq(harness.cdpOf('Page.setInterceptFileChooserDialog').length, 2, '诱导期间拦截开启，结束即关闭');
      eq(harness.leakedDialogs.length, 0, '没有选择器漏到用户屏幕上');
    } finally { await harness.teardown(); }
  }
  {
    // ③ 页面打开了无法代填的选择器（File System Access API）→ 取消它并如实报未装载
    const harness = createHarness({ frames: { 0: INDUCE_HTML } });
    try {
      const { idFor } = await scanRows(harness);
      harness.setMouseReleased(() => harness.emitChooser({ frameId: 'ROOTFRAME', mode: 'selectMultiple' }));
      const result = await setFiles({ elementId: idFor('#pick'), paths: ['inputs/resume.pdf'] });
      check(!result.success, '无法代填的选择器不被当成成功');
      eq(result.data?.outcome, 'unknown', '点击已发出 → 结果未知（先观察现状）');
      eq(result.data?.errorKind, 'EXECUTION_UNCERTAIN', '错误分类为结果未确认');
      eq((result.data?.cause as any)?.errorCode, 'INDUCE_INCONCLUSIVE', '错误码 INDUCE_INCONCLUSIVE');
      check(/PICKER_UNSUPPORTED/.test(String(result.data?.nativeFallbackReason)), '回退原因说明是无法代填的选择器', result.data?.nativeFallbackReason);
      check(
        harness.cdpOf('Page.setInterceptFileChooserDialog').some((call) => call.params.cancel === true),
        '无法代填的选择器被取消（给页面补发 cancel）',
      );
      eq(harness.leakedDialogs.length, 0, '选择器没有漏到用户屏幕上');
      eq(harness.callsOf('downloads.removeFile').length, 1, '已落盘的临时文件被清理');
    } finally { await harness.teardown(); }
  }
  {
    // ④ 点击后什么都没出现 → 动作已发出、结果未知，引导重新 scan
    //    （「点击没有反应」不带上传语义，scan 不会为它出行；这里直接登记引用，
    //    模拟模型拿着一张过时/误读的凭证调用）
    const harness = createHarness({ frames: { 0: INDUCE_HTML } });
    try {
      await scanRows(harness);
      const dead = harness.mainDoc().getElementById('dead')!;
      const deadId = harness.inFrame(0, () => ((harness.mainDoc() as any).__agentNexusReferences.register(dead))) as string;
      const result = await setFiles({ elementId: deadId, paths: ['inputs/resume.pdf'] });
      check(!result.success, '没有可装载控件时不算成功');
      eq(result.data?.outcome, 'unknown', '点击已发出 → 结果未知');
      eq((result.data?.cause as any)?.errorCode, 'INDUCE_INCONCLUSIVE', '错误码 INDUCE_INCONCLUSIVE');
      check(/重新 browser_upload\(action="scan"\)/.test(result.error ?? ''), '引导重新 scan 而不是重复点击');
      check(/不要直接重试|不要对同一凭证重复点击/.test(textOf(result) + (result.error ?? '')), '明确告知先观察、不要盲目重试');
      eq(harness.interceptState(), false, '拦截已关闭');
      eq(harness.leakedDialogs.length, 0, '没有选择器漏到用户屏幕上');
      eq(harness.callsOf('downloads.removeFile').length, 1, '临时文件被清理');
    } finally { await harness.teardown(); }
  }
  {
    // ⑤ 可信点击做不了（目标不可见）→ 派发前就被拒绝，降级为合成点击；
    //    诱导出来的 input 仍走原生直达（落盘文件已就位）
    const harness = createHarness({ frames: { 0: '<div id="pick" role="button" data-hidden>选择文件</div>' } });
    try {
      const { idFor } = await scanRows(harness);
      const doc = harness.mainDoc();
      doc.getElementById('pick')!.addEventListener('click', () => {
        const input = doc.createElement('input');
        input.type = 'file';
        input.id = 'lazyUp';
        doc.body.append(input);
      });
      harness.stagedSizes.set('resume.pdf', RESUME_BYTES.length);
      const result = await setFiles({ elementId: idFor('#pick'), paths: ['inputs/resume.pdf'] });
      check(result.success, '合成点击诱导出 input 后完成装载', result.error);
      eq(result.data?.method, 'native', '文件已落盘 → 诱导出的 input 走原生直达');
      eq(harness.cdpOf('Input.dispatchMouseEvent').length, 0, '目标不可见时可信点击在派发前就被拒绝（不盲点）');
      check(/ACTIVATION_REFUSED/.test(String(result.data?.nativeNotes)), '可信点击被拒的原因如实记录在结果里', result.data?.nativeNotes);
      const setCalls = harness.cdpOf('DOM.setFileInputFiles');
      eq(setCalls.length, 1, '只装载一次');
      eq(harness.leakedDialogs.length, 0, '没有选择器漏到用户屏幕上');
    } finally { await harness.teardown(); }
  }

  // ── set_files：封闭影子树里藏得很深的 input（注入侧看不见，CDP DOM 域能看见）──
  {
    const harness = createHarness({
      frames: { 0: '<div id="closedHost" class="upload-box" role="button" tabindex="0" data-rect="10,10,200,80">上传附件</div>' },
    });
    try {
      const host = harness.mainDoc().getElementById('closedHost')!;
      const root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = '<input type="file" id="deepUp" style="display:none"><button type="button">选择文件</button>';
      harness.registerClosedRoot(host, root);
      const deepUp = root.querySelector('#deepUp') as HTMLInputElement;
      const events: string[] = [];
      for (const type of ['input', 'change']) deepUp.addEventListener(type, (event) => events.push(`${type}:${event.isTrusted}`));
      harness.stagedSizes.set('resume.pdf', RESUME_BYTES.length);
      const { idFor } = await scanRows(harness);
      const loaded = await setFiles({ elementId: idFor('#closedHost'), paths: ['inputs/resume.pdf'] });
      check(loaded.success && loaded.data?.method === 'native', '封闭影子树里的 input 被 CDP 深搜找到并原生装载', loaded.error ?? loaded.data);
      eq(harness.cdpOf('Input.dispatchMouseEvent').length, 0, 'input 已在 DOM 里：不需要任何点击');
      eq(harness.cdpOf('Page.setInterceptFileChooserDialog').length, 0, '不需要拦截文件选择器');
      eq(harness.cdpOf('DOM.setFileInputFiles').length, 1, '装载一次');
      check(events.some((entry) => entry.startsWith('change')), '影子树里的 input 收到了装载事件');
      eq((loaded.data?.target as any)?.induced, false, '未经诱导');
      eq(harness.callsOf('downloads.removeFile').length, 1, '临时文件已清理');
    } finally { await harness.teardown(); }
  }
  {
    // 子树里有多个候选 → 不猜：如实记录，改由页面自己的选择器决定
    const harness = createHarness({
      frames: { 0: '<div id="closedHost" class="upload-box" role="button" tabindex="0" data-rect="10,10,200,80">上传附件</div>' },
    });
    try {
      const host = harness.mainDoc().getElementById('closedHost')!;
      const root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = '<input type="file" id="firstUp" style="display:none"><input type="file" id="secondUp" multiple style="display:none"><button type="button">选择文件</button>';
      harness.registerClosedRoot(host, root);
      harness.stagedSizes.set('resume.pdf', RESUME_BYTES.length);
      const { idFor } = await scanRows(harness);
      // 页面点击后打开的是第二个 input（多选的那个）
      harness.setMouseReleased(() => harness.emitChooser({
        frameId: 'ROOTFRAME', mode: 'selectMultiple', backendNodeId: harness.backendNodeIdOf(root.querySelector('#secondUp')!),
      }));
      const loaded = await setFiles({ elementId: idFor('#closedHost'), paths: ['inputs/resume.pdf'] });
      check(loaded.success && loaded.data?.method === 'native', '有歧义时改走诱导：由页面打开的选择器决定装进哪个 input', loaded.error ?? loaded.data);
      check(/HIDDEN_INPUT_AMBIGUOUS/.test(String(loaded.data?.nativeNotes)), '深搜歧义如实记录在结果里', loaded.data?.nativeNotes);
      const setCall = harness.cdpOf('DOM.setFileInputFiles')[0];
      eq(setCall.params.backendNodeId, harness.backendNodeIdOf(root.querySelector('#secondUp')!), '装载的是页面自己打开的那个 input');
      eq(harness.leakedDialogs.length, 0, '没有选择器漏到用户屏幕上');
    } finally { await harness.teardown(); }
  }

  {
    // 封闭影子树组件在点击后才把 input 挂进影子树（不打开选择器）：注入侧的差分
    // 什么都看不到，点击后的 CDP 深搜认领它 → 原生装载
    const harness = createHarness({
      frames: { 0: '<div id="closedHost" class="upload-box" role="button" tabindex="0" data-rect="10,10,200,80">上传附件</div>' },
    });
    try {
      const host = harness.mainDoc().getElementById('closedHost')!;
      const root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = '<button type="button">选择文件</button>';
      harness.registerClosedRoot(host, root);
      // 可信点击到达页面时（替身的 mouseReleased 钩子），组件把 input 挂进封闭影子树
      const lazyInput = harness.mainDoc().createElement('input');
      lazyInput.type = 'file';
      lazyInput.id = 'lazyClosedUp';
      harness.setMouseReleased(() => root.append(lazyInput));
      harness.stagedSizes.set('resume.pdf', RESUME_BYTES.length);
      const { idFor } = await scanRows(harness);
      const result = await setFiles({ elementId: idFor('#closedHost'), paths: ['inputs/resume.pdf'] });
      check(result.success && result.data?.method === 'native', '点击后才出现在封闭影子树里的 input 被深搜认领并原生装载', result.error ?? result.data);
      eq((result.data?.target as any)?.induced, true, '结果标注为诱导装载');
      const setCall = harness.cdpOf('DOM.setFileInputFiles')[0];
      eq(setCall?.params.backendNodeId, harness.backendNodeIdOf(lazyInput), '装载的是点击后才出现的那个 input');
      eq(harness.cdpOf('Input.dispatchMouseEvent').length, 3, '只做了一次可信点击');
    } finally { await harness.teardown(); }
  }

  // ── set_files：失效凭证 / 标签页不符 ──
  {
    const harness = createHarness({ frames: { 0: '<input type="file" id="cv" style="display:none">' } });
    try {
      const { idFor } = await scanRows(harness);
      const staleId = idFor('#cv').replace(/:\d+$/, ':99999');
      const stale = await setFiles({ elementId: staleId, paths: ['inputs/resume.pdf'] });
      check(
        !stale.success && /STALE_ELEMENT|FRAME_NOT_RESOLVED/.test(stale.error ?? ''),
        '失效凭证被拒绝（引用已不存在：STALE_ELEMENT，或连所属 frame 都定位不到：FRAME_NOT_RESOLVED）',
        stale.error,
      );
      eq(stale.data?.outcome, 'not_dispatched', '未装载');
      eq(harness.callsOf('downloads.download').length, 0, '失效凭证不落盘');
      const foreignTab = await setFiles({ elementId: idFor('#cv').replace(/^anx:\d+:/, 'anx:42:'), paths: ['inputs/resume.pdf'] });
      check(!foreignTab.success && /WRONG_TAB/.test(foreignTab.error ?? ''), '凭证属于别的标签页时报 WRONG_TAB 并给出 tabId 指引');
      eq(foreignTab.data?.outcome, 'not_dispatched', '未装载');
      eq(harness.callsOf('downloads.download').length, 0, '标签页不符不落盘');
    } finally { await harness.teardown(); }
  }
}
