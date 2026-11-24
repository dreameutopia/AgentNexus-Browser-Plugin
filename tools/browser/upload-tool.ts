/**
 * browser_upload —— 网页文件上传工具（默认注入的核心工具）
 *
 * 存在理由：上传能力此前散在三处且互不兼容——file_uploader 依赖后端取文件
 * （已删除）、browser_interact 的 set_files 有 8MB 传输上限且与观察通道脱节、
 * file_upload_getter 返回 CSS 选择器与 elementId 凭证体系不兼容（均已下线）。
 * 本工具把「感知 → 凭证 → 装载 → 回读」收敛为唯一入口：
 *
 *   - scan     一键盘点全页上传面（隐藏 file input / 拖拽区 / 选择文件按钮），
 *              走 elementScanPayload 的 'uploads' 模式 + elementId 注册表，
 *              分页契约与 browser_observe 逐条同源（snapshotId 冻结、
 *              QUERY_MISMATCH、STALE_SNAPSHOT、PAGE_OUT_OF_RANGE、交付前引用
 *              二次校验）。
 *   - set_files 工作区文件 → 目标控件。装载策略是三级阶梯，前一级的**前置**
 *              条件不满足才降到下一级；文件一旦可能已交给页面就绝不降级——
 *              那会造成重复上传。
 *
 *       ① 原生·直达   目标是 file input：工作区字节经浏览器下载目录落成临时
 *                     文件 → CDP `DOM.setFileInputFiles`。事件由浏览器派发
 *                     （isTrusted=true），页面拿到的是真实磁盘文件。
 *       ② 原生·诱导   目标是按钮 / 可点击壳且暂无 input：拦截文件选择器 →
 *                     **可信点击**（带用户激活，页面才会去打开选择器；合成点击
 *                     打不开）→ 页面自己打开的那个 input 由
 *                     `Page.fileChooserOpened` 直接给出 → 代填。没有弹出选择器
 *                     时按「点击前后差分」找新出现的 input（懒创建 / 面板内）。
 *       ③ 注入回退    字节分块注入页面组装 File：input 赋值（先回读再派发
 *                     事件）或拖放序列。事件为合成（isTrusted=false）。
 *
 *              什么情况直接走 ③：confirm=true（隐私敏感——文件只在内存里传递，
 *              不写入下载目录）、文件名无法原样落盘（浏览器会拒绝或改名，而网站
 *              看到的就是落盘文件名）、目标在跨进程 frame 里（调试会话触达不到）。
 *
 * 审批：requiresConfirm + requiresConfirmActions=['set_files']（scan 是纯盘点，
 * 不拦）——把文件内容交给网站属于数据出境，由统一 confirm 规则把关。
 */

import type { ToolResult } from '@/common/tool-handler';
import type { ToolMetadata, ToolExecutionContext } from '../registry';
import type { OpenAITool } from '@/common/openai-types';
import { BaseBrowserTool } from '../base/browser-tool';
import {
  executeScriptBounded,
  readPageFrames,
  addFrameIssue,
  PageReadError,
  type FrameReadReport,
} from '../common/frame-read';
import {
  elementScanPayload,
  type PayloadElement,
  type PayloadResult,
} from '@/tools/automation/shared/element-scan-payload';
import { validateElementReferences } from '@/tools/automation/shared/element-reference';
import {
  recordElementFrames,
  resolveElementFrame,
  describeFrameResolutionFailure,
} from './frame-resolution';
import { resolveTabTarget } from './tab-target';
import {
  boundedText,
  exclusiveText,
  textTab,
  readableTextError,
} from './text-runtime';
import { withGuiCancellation } from '../vision/gui-cancellation';
import { browserChrome } from './browser-scope';
import { setFileInputPayload, type UploadPayloadSpec } from './set-file-input-payload';
import {
  resolveUploadTargetPayload,
  type UploadPierceStep,
  type UploadTargetPhase,
  type UploadTargetResolution,
} from './upload-target-payload';
import {
  FileChooserCapture,
  UploadNativeError,
  activateTrusted,
  attachDebugger,
  findFileInputWithin,
  isTimeoutError,
  locateFileInput,
  locateNodeByPath,
  resolveCdpFrameId,
  setFilesNative,
  verifyFileInput,
  FILE_CHOOSER_WAIT_MS,
  type ExpectedFile,
  type NativeLoadSuccess,
} from './upload-native';
import {
  cleanupTempFile,
  materializeTempFile,
  type MaterializeResult,
  type StagedTempFile,
} from './upload-staging';
import {
  CONFIRM_GUIDANCE,
  CONFIRM_PARAMETER_DESCRIPTION,
} from '../confirmation-policy';
import { requireWorkspaceChatId } from '@/utils/python-workspace/artifact-contract';
import { parseWorkspaceFilePath, readWorkspaceSnapshot } from '@/utils/python-workspace/workspace-files';
import { WORKSPACE_MAX_FILE_BYTES } from '@/utils/python-workspace/paths';
import { WorkspaceOperationError } from '@/utils/shared/error-details';
import { BROWSER_UPLOAD_TOOL_ID } from './upload-contract';

type Action = 'scan' | 'set_files';

interface Params {
  action: Action;
  tabId?: number;
  frameId?: number;
  /** scan：续读冻结快照 */
  snapshotId?: string;
  page?: number;
  pageSize?: number;
  regex?: string;
  includeDetails?: boolean;
  /** set_files：scan 返回的凭证 */
  elementId?: string;
  paths?: string[];
  description?: string;
  confirm?: boolean;
}

/** 各 action 允许携带的参数（跨 action 误传一律拒绝，与 file_util 同纪律）。 */
const ALLOWED_PARAMS: Record<Action, readonly string[]> = {
  scan: ['tabId', 'frameId', 'snapshotId', 'page', 'pageSize', 'regex', 'includeDetails', 'description', 'confirm'],
  set_files: ['elementId', 'frameId', 'paths', 'tabId', 'description', 'confirm'],
};

/** 分页常量——与 browser_observe 同源口径（observe.ts 是规范源：TTL 120s、快照容量 8、每页上限 40）。 */
const PAGE_SIZE_DEFAULT = 40;
const PAGE_SIZE_MAX = 40;
const SNAPSHOT_TTL = 120_000;
const SNAPSHOT_CAP = 8;
const PATHS_MAX = 5;
const PATH_MAX_LEN = 300;
const DESCRIPTION_MAX_LEN = 2000;
const REGEX_MAX_LEN = 500;
const ANX_ELEMENT_ID = /^anx:(\d+):[a-f0-9-]+:\d+$/;

/** 注入通道的字节分块：每块 ≤ ~600K 字符，注入参数不撑爆单次脚本消息。 */
const INJECTION_CHUNK_BYTES = 450_000;
/** 单次装载的总时限（含暂存与诱导）：大文件按体量追加，封顶 4 分钟。 */
const LOAD_BASE_BUDGET_MS = 60_000;
const LOAD_MAX_BUDGET_MS = 240_000;
const LOAD_MS_PER_MB = 1_500;
/** 单个临时文件落盘预算：部分类型要过浏览器的下载安全检查，实测可到 7–11 秒。 */
const STAGE_BASE_BUDGET_MS = 30_000;
const STAGE_MS_PER_MB = 5_000;

/** 隐私敏感装载的通道说明（confirm=true：文件不落盘）。 */
const SENSITIVE_NO_DISK_REASON =
  'PRIVACY_NO_DISK：本次按隐私敏感（confirm=true）处理，文件只在内存中传给页面、不写入下载目录';

/** 扩展名 → MIME（工作区条目自身没有 MIME 类型时的兜底）。 */
const WORKSPACE_MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  avif: 'image/avif',
  zip: 'application/zip',
  gz: 'application/gzip',
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar',
  tar: 'application/x-tar',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  xml: 'application/xml',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  ics: 'text/calendar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  dotx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ppsx: 'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  woff: 'font/woff',
  woff2: 'font/woff2',
};
function mimeOfWorkspaceFile(name: string): string {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return WORKSPACE_MIME_BY_EXT[ext] || 'application/octet-stream';
}

/**
 * 字节 → base64 分块（每块 ≤ ~600K 字符）。除最后一块外按 3 字节对齐切片。
 * 空文件返回空数组——没有字节可传。
 */
function base64ChunksOf(bytes: Uint8Array, maxBytesPerChunk = INJECTION_CHUNK_BYTES): string[] {
  const aligned = Math.floor(maxBytesPerChunk / 3) * 3;
  const chunks: string[] = [];
  const encode = (slice: Uint8Array): string => {
    let binary = '';
    const BATCH = 0x8000;
    for (let i = 0; i < slice.length; i += BATCH)
      binary += String.fromCharCode.apply(
        null,
        Array.from(slice.subarray(i, i + BATCH)),
      );
    return btoa(binary);
  };
  for (let offset = 0; offset < bytes.length; offset += aligned)
    chunks.push(encode(bytes.subarray(offset, Math.min(offset + aligned, bytes.length))));
  return chunks;
}

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;

/** 从「码：文案」里取回稳定错误码（共享引擎抛出的错误都遵守这个前缀约定）。 */
const codeOf = (message: string, fallback: string): string =>
  message.match(/^\[?([A-Z][A-Z0-9_]+)[\]：:]/)?.[1] ?? fallback;

interface UploadElement extends PayloadElement {
  frameId: number;
}

interface UploadSnapshot {
  tabId: number;
  url: string;
  timestamp: number;
  pageSize: number;
  regex: string;
  includeDetails: boolean;
  frameId?: number;
  elements: UploadElement[];
  fingerprints: Map<number, string>;
  frameDiagnostics: FrameReadReport;
}

// ────────────────────────── set_files 的执行状态与失败模型 ──────────────────────────

type UploadPhase = 'validate' | 'workspace' | 'resolve' | 'stage' | 'induce' | 'load';

/**
 * 带稳定错误码与执行阶段的失败。错误码是模型自纠的唯一依据（文案可以改，
 * 码不能漂），阶段说明失败发生在哪一步。
 */
class UploadFailure extends Error {
  constructor(
    readonly code: string,
    readonly phase: UploadPhase,
    detail: string,
  ) {
    super(detail.startsWith(`${code}：`) ? detail : `${code}：${detail}`);
    this.name = 'UploadFailure';
  }
}

/** 一次 set_files 调用的事实账本：失败时据此定性，而不是靠猜。 */
interface UploadExecutionState {
  validated: boolean;
  phase: UploadPhase;
  /** 页面已被触碰（点击 / 装载 / 拖放已发出）——之后的失败一律按「结果未知」上报 */
  dispatched: boolean;
  /** 文件已交给 input（装载成功）——之后任何收尾失败都不得回退重装 */
  loaded: boolean;
  method: 'native' | 'injected';
  nativeFallbackReason?: string;
  tempIds: number[];
  frameId?: number;
}

interface UploadPlan {
  elementId: string;
  frameId?: number;
  tabId?: number;
  paths: string[];
  chatId: string;
  sensitive: boolean;
}

interface WorkspaceUploadFile {
  path: string;
  /** 网站最终看到的文件名（工作区路径的最后一段） */
  name: string;
  size: number;
  mime: string;
  lastModified?: number;
  blob: Blob;
}

/** 已就位的临时文件与期望回读结果。 */
interface StagedLoad {
  temps: StagedTempFile[];
  expected: ExpectedFile[];
}

/** 一次装载内各步骤共享的上下文。 */
interface LoadContext {
  tabId: number;
  frameId: number;
  files: WorkspaceUploadFile[];
  token: string;
  state: UploadExecutionState;
  signal: AbortSignal | undefined;
  context: ToolExecutionContext | undefined;
  /** 每一步页面交互前的统一前置检查：未取消、未超时、标签页与文档未变 */
  check: () => Promise<void>;
  /** 目标控件是诱导出来的（点击后才出现的 input）——结果里如实标注 */
  induced?: boolean;
  /** 隐私敏感（confirm=true）：文件只在内存里传递，绝不落盘 */
  sensitive?: boolean;
}

type ResolvedInput = Extract<UploadTargetResolution, { ok: true; kind: 'input' }>;
type ResolvedTarget = Exclude<UploadTargetResolution, { ok: false }>;

export class BrowserUploadTool extends BaseBrowserTool {
  name = BROWSER_UPLOAD_TOOL_ID;

  metadata: ToolMetadata = {
    name: BROWSER_UPLOAD_TOOL_ID,
    description:
      '网页文件上传：scan 一键盘点上传控件凭证（隐藏 file input/拖拽区/按钮），set_files 从会话工作区装载文件（浏览器原生通道优先、注入/拖放回退）',
    category: 'browser',
    version: '2.0.0',
    permissions: ['downloads', 'debugger', 'scripting'],
    // 盘点不拦；装载 = 把文件交给网站（数据出境），走统一 confirm 规则的
    // 动作级子集。requiresConfirmActions 只是把 confirm 的适用面收窄到
    // set_files——语义级审批的总开关仍是 requiresConfirm（缺它整条审批是死的）。
    requiresConfirm: true,
    requiresConfirmActions: ['set_files'],
    tags: ['browser', 'upload', 'file', 'form'],
  };

  openaiSchema: OpenAITool = {
    type: 'function',
    function: {
      name: BROWSER_UPLOAD_TOOL_ID,
      description:
        '<browser-upload>\n' +
        '  <capability>两步网页文件上传：scan 一键盘点全页上传面并返回 elementId 凭证；set_files 把会话工作区文件装进指定目标。装载优先走浏览器原生通道（真实文件 + 可信事件 isTrusted=true），原生不可用时自动回退页面注入（合成事件）。</capability>\n' +
        '  <actions>\n' +
        '    <action name="scan">一键盘点当前页所有文件上传控件：隐藏 file input、拖拽区、选择文件按钮（跨全部可注入 frame，每处上传面一行）。行内给出类型（input_file / upload_dropzone / upload_button）、accept、多选、隐藏、禁用与 elementId/frame 凭证。分页与 browser_observe 同规范：首查省略 snapshotId（page 缺省 1、每页最多 40），续读传 snapshotId + 返回的 nextPage；改变 regex/pageSize/frameId、执行过动作或页面变化后省略 snapshotId 从 page=1 重采。</action>\n' +
        '    <action name="set_files">把工作区文件（paths，1-5 个相对路径，如 inputs/简历.pdf）装进 scan 返回的凭证，按目标形态自动分流：凭证是 file input（或含 input 的壳）→ 直接装载并回读 input.files（outcome=files_set）；凭证是按钮/可点击壳且暂无 input → 先真实点击让控件创建 input（系统文件选择器已被拦截，不会弹出），再装载；纯拖拽区 → 派发携带文件的拖放序列（outcome=files_dropped，仅表示事件已派发）。**装载成功 ≠ 业务接收**——必须观察页面回显（文件名/进度/缩略图）再继续。把文件内容交给网页 = 向该站点传输数据：隐私文件（简历/证件）或可疑站点按 confirm 审批规则请求用户放行。</action>\n' +
        '  </actions>\n' +
        '  <channels>原生通道：文件先落到浏览器下载目录的 agentnexus-upload/ 临时子目录（装载后立即删除；浏览器下载气泡会短暂出现该条目），再由浏览器本体装载——事件可信，与真实用户选择文件等价。需要调试器可用、且浏览器未开启「下载前询问每个文件的保存位置」；不满足时自动回退注入，原因见返回的 nativeFallbackReason。confirm=true（隐私敏感）时固定走注入：文件只在内存中传递，不写入磁盘。</channels>\n' +
        '  <references>凭证来自 scan：elementId 原样复制；frameId 可省略（按 elementId 自动定位）。导航或页面操作后凭证失效（STALE_ELEMENT），重新 scan 取新凭证。</references>\n' +
        '  <size>传输无大小上限（受会话工作区单文件 128MB 存储上限约束）；单次 1-5 个文件；multiple=false 的控件一次只装一个。</size>\n' +
        '  <result>outcome：files_set（input 已装载）/ files_dropped（拖放事件已派发）/ not_dispatched（未装载，可修正后重试）/ unknown（动作已发出但未确认——先核对页面现状，不要原样重放）。data.method：native（浏览器原生，可信事件）/ injected（页面注入，合成事件）。data.readback：matched / cleared_by_page（页面读取后已清空 input，属正常行为）/ changed_by_page。</result>\n' +
        '  <errors>STALE_ELEMENT / AMBIGUOUS_TARGET → 重新 scan；FILE_NOT_FOUND / INVALID_PATH → 用 file_util(action="list") 核对路径；INDUCE_INCONCLUSIVE → 点击后没有出现可装载的控件（可能打开了上传面板），重新 scan 后对新的凭证调用；FRAME_NOT_RESOLVED → 显式传 frameId 或重新 scan。</errors>\n' +
        '</browser-upload>' +
        CONFIRM_GUIDANCE,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['scan', 'set_files'] },
          tabId: {
            type: 'integer',
            minimum: 0,
            description:
              '目标标签页 ID（可选；省略=当前活动页）。显式传入会先核对存在性与可注入性，再切换到该页。',
          },
          frameId: {
            type: 'integer',
            minimum: 0,
            description:
              'scan：限定只扫该 frame；set_files：凭证所在 frame（可省略——按 elementId 自动定位，显式传入直接采信）。',
          },
          snapshotId: {
            type: 'string',
            description:
              '仅 scan：续读上次返回的冻结快照。新查询省略；条件变化、动作之后或页面变化后也省略（从 page=1 重采）。',
          },
          page: {
            type: 'integer',
            minimum: 1,
            description:
              '仅 scan：快照页码（1 起）。首查省略或传 1；续读必须带 snapshotId 并传返回的 nextPage。',
          },
          pageSize: {
            type: 'integer',
            minimum: 1,
            maximum: PAGE_SIZE_MAX,
            description: `仅 scan：每页条数（缺省 ${PAGE_SIZE_DEFAULT}，上限 ${PAGE_SIZE_MAX}）。与快照绑定：续读变更会报 QUERY_MISMATCH。`,
          },
          regex: {
            type: 'string',
            description: '仅 scan：按控件描述/名称等文本过滤（大小写不敏感，≤500 字符）。命中行置顶并带 ✓ 标记。',
          },
          includeDetails: {
            type: 'boolean',
            description:
              '仅 scan：是否返回结构化 details（kind/accept/multiple/visible/hasInput/disabled，默认 true）。',
          },
          elementId: {
            type: 'string',
            description: '仅 set_files：原样复制 scan 返回的 elementId 凭证。',
          },
          paths: {
            type: 'array',
            minItems: 1,
            maxItems: PATHS_MAX,
            uniqueItems: true,
            items: { type: 'string', minLength: 1, maxLength: PATH_MAX_LEN },
            description:
              '仅 set_files：工作区相对路径（如 inputs/简历.pdf、results/chart.xlsx），1-5 个、不可重复。文件从会话工作区读出后装进目标——把文件交给网页即向站点传输数据；隐私文件按 confirm 审批规则请求放行（confirm=true 时文件只在内存中传递、不写入磁盘）。',
          },
          description: {
            type: 'string',
            description: '具体目标、所属记录及操作意图（set_files 必填；scan 可省略）。',
          },
          confirm: {
            type: 'boolean',
            description: CONFIRM_PARAMETER_DESCRIPTION,
          },
        },
        required: ['action'],
        anyOf: [
          { type: 'object', properties: { action: { type: 'string', enum: ['scan'] } }, required: ['action'] },
          {
            type: 'object',
            properties: { action: { type: 'string', enum: ['set_files'] } },
            required: ['action', 'elementId', 'paths', 'description'],
          },
        ],
      },
    },
  };

  private snapshots = new Map<string, UploadSnapshot>();

  async execute(
    input: Params,
    context?: ToolExecutionContext,
  ): Promise<ToolResult> {
    // 上下文错误必须原样上抛（tool-executor 据此把整个调用转发到 background）：
    // 放进 try 会把它吞成普通错误结果，转发永远不触发。
    this.ensureBackgroundContext();
    try {
      if (
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        (input.action !== 'scan' && input.action !== 'set_files')
      )
        throw new Error('INVALID_ARGUMENT：action 无效，必须是 scan 或 set_files');
      if (input.action === 'scan') {
        const allowed = new Set(['action', ...ALLOWED_PARAMS.scan]);
        const stray = Object.keys(input).filter((key) => !allowed.has(key));
        if (stray.length)
          throw new Error(
            `INVALID_ARGUMENT：存在不属于 action="scan" 的参数：${stray.join(', ')}。scan 仅接受 ${[...allowed].join('、')}`,
          );
        if (input.confirm !== undefined && typeof input.confirm !== 'boolean')
          throw new Error('INVALID_ARGUMENT：confirm 必须为布尔值');
        return await exclusiveText(
          () => {
            context?.signal?.throwIfAborted();
            return this.runScan(input, context);
          },
          8000,
          context?.signal,
        );
      }
      // set_files 的参数门在 runSetFiles 内：参数错误也要带 outcome/errorKind 结构返回。
      return await this.runSetFiles(input, context);
    } catch (error) {
      if (error instanceof Error && error.message.includes('background context')) throw error;
      return this.createErrorResponse(readableTextError(error));
    }
  }

  // ══════════════════════════ scan（感知） ══════════════════════════

  /**
   * 分页/快照契约与 browser_observe 逐条同源（observe.ts 是规范源）：
   * TTL 120s、容量 8、绑定字段 QUERY_MISMATCH、指纹复验 STALE_SNAPSHOT、
   * 页码越界不回退、交付前引用二次校验。
   */
  private async runScan(
    input: Params,
    context?: ToolExecutionContext,
  ): Promise<ToolResult> {
    const signal = context?.signal;
    const scopedFrame = input.frameId;
    try {
      if (input.regex !== undefined && (typeof input.regex !== 'string' || input.regex.length > REGEX_MAX_LEN))
        throw new Error(`INVALID_ARGUMENT：regex 必须是不超过 ${REGEX_MAX_LEN} 字符的字符串`);
      if (input.page !== undefined && (!Number.isSafeInteger(input.page) || input.page < 1))
        throw new Error('INVALID_ARGUMENT：page 必须是 ≥1 的整数');
      if (
        input.pageSize !== undefined &&
        (!Number.isSafeInteger(input.pageSize) || input.pageSize < 1 || input.pageSize > PAGE_SIZE_MAX)
      )
        throw new Error(`INVALID_ARGUMENT：pageSize 必须是 1-${PAGE_SIZE_MAX} 的整数`);
      if (input.includeDetails !== undefined && typeof input.includeDetails !== 'boolean')
        throw new Error('INVALID_ARGUMENT：includeDetails 必须是布尔值');
      if (scopedFrame !== undefined && (!Number.isSafeInteger(scopedFrame) || scopedFrame < 0))
        throw new Error('INVALID_ARGUMENT：frameId 必须是非负整数');
      if (input.description !== undefined && typeof input.description !== 'string')
        throw new Error('INVALID_ARGUMENT：description 必须是字符串');
      const page = input.page ?? 1;

      const target = await resolveTabTarget({
        tabId: input.tabId,
        tool: BROWSER_UPLOAD_TOOL_ID,
        context,
      });
      if (!target.ok) return this.createErrorResponse(target.error);
      // 固定已解析的标签页：等待期间用户可能切走活动页。
      const { tabId, url } = target;

      for (const [id, entry] of this.snapshots) {
        if (Date.now() - entry.timestamp >= SNAPSHOT_TTL) this.snapshots.delete(id);
      }

      let snapshotId = input.snapshotId?.trim();
      let snapshot: UploadSnapshot;
      const snapshotReused = !!snapshotId;
      if (snapshotId) {
        const stored = this.snapshots.get(snapshotId);
        if (!stored || stored.tabId !== tabId || stored.url !== url) {
          return this.createErrorResponse(
            'STALE_SNAPSHOT：快照不存在、已过期或页面/标签页已改变。' +
              (stored ? `该快照属于标签页 ${stored.tabId}，需要续读请显式传 tabId=${stored.tabId}；` : '') +
              '省略 snapshotId，从 page=1 重新采集。',
          );
        }
        if (
          (input.regex !== undefined && input.regex.trim() !== stored.regex) ||
          (scopedFrame !== undefined && scopedFrame !== stored.frameId)
        ) {
          return this.createErrorResponse(
            'QUERY_MISMATCH：快照绑定原过滤条件与扫描范围（regex/frameId）。改变或清除条件时省略 snapshotId，并从 page=1 开始。',
          );
        }
        if (input.pageSize !== undefined && input.pageSize !== stored.pageSize) {
          return this.createErrorResponse(
            'QUERY_MISMATCH：快照绑定原 pageSize。改变每页条数时省略 snapshotId，从 page=1 重采。',
          );
        }
        snapshot = stored;
      } else {
        if (page !== 1)
          return this.createErrorResponse(
            '翻页必须提供上次返回的 snapshotId；新查询必须从 page=1 开始。',
          );
        const regex = (input.regex || '').trim();
        if (regex) {
          try {
            new RegExp(regex, 'i');
          } catch (error) {
            return this.createErrorResponse(
              `INVALID_ARGUMENT：regex 语法错误：${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        const pageSize = input.pageSize ?? PAGE_SIZE_DEFAULT;
        const includeDetails = input.includeDetails !== false;

        const results = await readPageFrames(
          {
            target:
              scopedFrame !== undefined
                ? { tabId, frameIds: [scopedFrame] }
                : { tabId, allFrames: true },
            world: 'ISOLATED',
            func: elementScanPayload,
            args: ['uploads', regex, '', tabId, '', ''],
          },
          { operation: 'upload-scan', signal },
          context,
        );
        if (scopedFrame !== undefined && !results.frameDiagnostics.successfulFrameIds.includes(scopedFrame))
          return this.scopedFrameFailure(scopedFrame, results.frameDiagnostics);

        const elements: UploadElement[] = [];
        const fingerprints = new Map<number, string>();
        for (const frame of results) {
          const payload = frame.result as PayloadResult | null | undefined;
          if (
            !payload ||
            payload.error ||
            typeof payload.fingerprint !== 'string' ||
            !payload.fingerprint ||
            !Array.isArray(payload.elements)
          ) {
            addFrameIssue(results.frameDiagnostics, {
              frameId: frame.frameId,
              stage: 'read',
              code: 'PAYLOAD_ERROR',
              message: payload?.error || 'INCOMPLETE_SCAN: missing fingerprint/elements',
            });
            continue;
          }
          if (payload.truncated)
            addFrameIssue(results.frameDiagnostics, {
              frameId: frame.frameId,
              stage: 'read',
              scope: 'coverage',
              code: 'SCAN_TRUNCATED',
              message: payload.truncationReason || 'Traversal budget reached; upload candidates preserved',
            });
          fingerprints.set(frame.frameId, payload.fingerprint);
          for (const element of payload.elements) {
            if (
              !element ||
              typeof element.elementId !== 'string' ||
              !element.elementId ||
              typeof element.type !== 'string' ||
              !Number.isFinite(element.score)
            ) {
              addFrameIssue(results.frameDiagnostics, {
                frameId: frame.frameId,
                stage: 'read',
                scope: 'element',
                code: 'INVALID_ELEMENT_RESULT',
                message: 'Malformed upload record omitted; other records retained',
              });
              continue;
            }
            elements.push({ ...element, frameId: frame.frameId });
          }
        }
        if (!fingerprints.size)
          return {
            ...this.createErrorResponse(
              results.frameDiagnostics.issues.map((i) => i.message).join('; ') || 'INCOMPLETE_SCAN',
            ),
            data: { frameDiagnostics: results.frameDiagnostics },
          };
        // 排序：命中置顶 → 评分降序（payload 内已按 input 优先算好）→ 文档坐标 → 帧内稳定序
        elements.sort(
          (a, b) =>
            Number(b.isHit) - Number(a.isHit) ||
            (b.score || 0) - (a.score || 0) ||
            (a.y ?? 0) - (b.y ?? 0) ||
            a.frameId - b.frameId ||
            a.elementId.localeCompare(b.elementId),
        );
        snapshot = {
          tabId,
          url,
          timestamp: Date.now(),
          pageSize,
          regex,
          includeDetails,
          ...(scopedFrame !== undefined ? { frameId: scopedFrame } : {}),
          elements,
          fingerprints,
          frameDiagnostics: results.frameDiagnostics,
        };
        snapshotId = crypto.randomUUID();
        this.snapshots.set(snapshotId, snapshot);
        while (this.snapshots.size > SNAPSHOT_CAP)
          this.snapshots.delete(this.snapshots.keys().next().value!);
        recordElementFrames(
          tabId,
          elements.map((el) => ({ elementId: el.elementId, frameId: el.frameId })),
        );
      }

      // 快照指纹复验（新查同样跑：交付前确认文档未在扫描与分页之间变化）
      const validation = await this.validateSnapshot(snapshot, signal, context);
      const diagnostics: FrameReadReport[] = [snapshot.frameDiagnostics, validation.report];
      if (!validation.valid.size) {
        this.snapshots.delete(snapshotId!);
        return {
          ...this.createErrorResponse(
            'STALE_SNAPSHOT：文档、路由或 frame 集合已改变，请从 page=1 重采。',
          ),
          data: { frameDiagnostics: diagnostics },
        };
      }
      const totalElements = snapshot.elements.length;
      const totalPages = Math.max(1, Math.ceil(totalElements / snapshot.pageSize));
      if (page > totalPages)
        return this.createErrorResponse(
          `PAGE_OUT_OF_RANGE：共 ${totalPages} 页，请使用有效页码，不会重复返回最后一页。`,
        );
      const start = (page - 1) * snapshot.pageSize;
      const pageElements = snapshot.elements
        .slice(start, start + snapshot.pageSize)
        .filter((el) => validation.valid.has(el.frameId));

      // 交付前引用二次校验（与 observe 同构：帧级指纹 + 逐引用允许名单）。
      // 盘点只核对**身份**：既不要求可操作（禁用的上传控件也是页面存在上传能力
      // 的事实，行内会标「禁用」），也不要求已渲染——隐藏 file input 是上传控件
      // 的常态形态，按可见性判死会让整页盘点恒定失败。
      const invalidFrames = new Set<number>();
      const invalidElements = new Set<string>();
      await Promise.all(
        [...new Set(pageElements.map((el) => el.frameId))].map(async (frameId) => {
          let checked;
          try {
            checked = await readPageFrames(
              {
                target: { tabId, frameIds: [frameId] },
                world: 'ISOLATED',
                func: validateElementReferences,
                args: [
                  pageElements.filter((el) => el.frameId === frameId).map((el) => el.elementId),
                  false,
                  false,
                ],
              },
              { operation: 'upload-reference-validation', stage: 'validation', signal },
              context,
            );
          } catch (error) {
            invalidFrames.add(frameId);
            if (error instanceof PageReadError) diagnostics.push(error.frameDiagnostics);
            else throw error;
            return;
          }
          diagnostics.push(checked.frameDiagnostics);
          const referenceCheck = checked[0]?.result as
            | {
                valid?: boolean;
                fingerprint?: string;
                validElementIds?: string[];
                errors?: Array<{ elementId: string; message: string }>;
              }
            | undefined;
          if (
            checked.length !== 1 ||
            !referenceCheck ||
            (!referenceCheck.valid && !Array.isArray(referenceCheck.validElementIds)) ||
            referenceCheck.fingerprint !== snapshot.fingerprints.get(frameId)
          ) {
            invalidFrames.add(frameId);
            addFrameIssue(checked.frameDiagnostics, {
              frameId,
              stage: 'validation',
              code: 'STALE_ELEMENTS',
              message: 'Node identity or document fingerprint changed before delivery; frame omitted',
            });
            return;
          }
          if (Array.isArray(referenceCheck.validElementIds)) {
            const allowed = new Set(referenceCheck.validElementIds);
            const omittedIds = pageElements
              .filter((el) => el.frameId === frameId && !allowed.has(el.elementId))
              .map((el) => el.elementId);
            for (const id of omittedIds) invalidElements.add(id);
            if (omittedIds.length)
              addFrameIssue(checked.frameDiagnostics, {
                frameId,
                stage: 'validation',
                scope: 'element',
                elementIds: omittedIds,
                code: 'STALE_ELEMENTS',
                message: 'These references failed the identity check and were omitted; other references retained',
              });
            for (const failure of referenceCheck.errors || [])
              addFrameIssue(checked.frameDiagnostics, {
                frameId,
                stage: 'validation',
                scope: 'element',
                elementIds: [failure.elementId],
                code: 'REFERENCE_VALIDATION_FAILED',
                message: failure.message,
              });
          }
        }),
      );
      const delivered = pageElements.filter(
        (el) => !invalidFrames.has(el.frameId) && !invalidElements.has(el.elementId),
      );
      if (pageElements.length > 0 && delivered.length === 0)
        return {
          ...this.createErrorResponse('STALE_ELEMENTS：本页引用均未通过核验，省略 snapshotId 重采。'),
          data: { frameDiagnostics: diagnostics },
        };

      // 详情开关只影响载荷体积（不改变结果集）：续读省略时沿用快照，显式传入则以本次为准。
      const includeDetails = input.includeDetails ?? snapshot.includeDetails;
      const lines = delivered.map((el, i) => {
        const detail = (el.details || {}) as Record<string, unknown>;
        const parts = [`${start + i + 1}. [${el.type}] ${clip(el.description || '-', 120)}`];
        if (typeof detail.accept === 'string' && detail.accept) parts.push(`accept=${clip(detail.accept, 60)}`);
        if (detail.multiple === true) parts.push('多选');
        if (detail.visible === false) parts.push('隐藏');
        if (detail.hasInput === false) parts.push('无内嵌input');
        if (detail.disabled === true) parts.push('禁用');
        parts.push(el.elementId, `frame=${el.frameId}`);
        // 命中置顶并带 ✓ 标记（与 observe 的 Hit 列同口径）
        return parts.join(' | ') + (snapshot.regex && el.isHit ? ' ✓' : '');
      });
      const details = includeDetails
        ? delivered.map((el) => {
            const detail = (el.details || {}) as Record<string, unknown>;
            return {
              elementId: el.elementId,
              frameId: el.frameId,
              kind: typeof detail.kind === 'string' ? detail.kind : el.type,
              accept: typeof detail.accept === 'string' ? detail.accept : '',
              multiple: detail.multiple === true,
              visible: detail.visible !== false,
              hasInput: detail.hasInput !== false,
              disabled: detail.disabled === true,
            };
          })
        : undefined;
      const totalHits = snapshot.elements.filter((el) => el.isHit).length;
      const nextPage = page < totalPages ? page + 1 : null;
      const message =
        `本页 ${delivered.length} 条 / 共 ${totalElements} 条（快照第 ${page}/${totalPages} 页，每页 ${snapshot.pageSize} 条${snapshotReused ? '，复用快照' : ''}）。` +
        (delivered.length
          ? snapshot.regex && !totalHits
            ? '没有任何控件命中过滤条件，下面仍是全部候选。'
            : '按行取 elementId 凭证，用 action="set_files" 装载文件。'
          : '');
      return {
        success: true,
        isError: false,
        content: [{ type: 'text', text: message }],
        data: {
          action: 'scan',
          elements: delivered.length ? lines.join('\n') : '_No upload controls found_',
          snapshotId: snapshotId!,
          tabId,
          url,
          query: { regex: snapshot.regex },
          ...(details ? { details } : {}),
          frameDiagnostics: diagnostics,
          partial:
            diagnostics.some((d) => d.status && d.status !== 'complete') ||
            delivered.length !== pageElements.length,
          omittedElements: pageElements.length - delivered.length,
          totalElements,
          page,
          pageSize: snapshot.pageSize,
          totalPages,
          nextPage,
          snapshotReused,
          filtered: !!snapshot.regex,
          ...(snapshot.regex ? { totalHits } : {}),
          ...(totalElements === 0
            ? {
                hint: '未检测到文件上传控件——若上传面板需要先打开（点「上传」按钮/切换页签），先用 browser_interact 打开后再 scan。',
              }
            : {}),
        },
        primary: 'content',
      };
    } catch (error) {
      const message = readableTextError(error);
      // 限定 frame 的扫描在 frame 不存在 / 不可注入时收敛为 FRAME_NOT_FOUND：
      // 「换个 frame 或省略 frameId 重来」才是可执行的下一步。
      if (
        scopedFrame !== undefined &&
        (error instanceof PageReadError || /NO_RESULT|PERMISSION_DENIED|INJECTION_FAILED/.test(message))
      )
        return this.scopedFrameFailure(
          scopedFrame,
          error instanceof PageReadError ? error.frameDiagnostics : undefined,
          error instanceof PageReadError ? undefined : message,
        );
      return {
        ...this.createErrorResponse('上传控件盘点失败；等待稳定后从 page=1 重采', new Error(message)),
        ...(error instanceof PageReadError ? { data: { frameDiagnostics: error.frameDiagnostics } } : {}),
      };
    }
  }

  private scopedFrameFailure(frameId: number, report?: FrameReadReport, cause?: string): ToolResult {
    const detail =
      cause || report?.issues.find((issue) => issue.frameId === frameId)?.message || '';
    return {
      ...this.createErrorResponse(
        `FRAME_NOT_FOUND：frameId=${frameId} 不存在或不可注入${detail ? `（${detail}）` : ''}。请省略 frameId 扫描所有可访问 frame，或确认页面内嵌框架已加载。`,
      ),
      ...(report ? { data: { frameDiagnostics: report } } : {}),
    };
  }

  /** 快照指纹复验：逐帧回探 fingerprint（与 observe.validate 同构）。 */
  private async validateSnapshot(
    snapshot: UploadSnapshot,
    signal?: AbortSignal,
    context?: ToolExecutionContext,
  ): Promise<{ valid: Set<number>; report: FrameReadReport }> {
    const results = await readPageFrames(
      {
        target:
          snapshot.frameId !== undefined
            ? { tabId: snapshot.tabId, frameIds: [snapshot.frameId] }
            : { tabId: snapshot.tabId, allFrames: true },
        world: 'ISOLATED',
        func: validateElementReferences,
        args: [[]],
      },
      { operation: 'upload-document-validation', stage: 'validation', signal },
      context,
    );
    const valid = new Set<number>();
    for (const frame of results) {
      if (!snapshot.fingerprints.has(frame.frameId)) {
        addFrameIssue(results.frameDiagnostics, {
          frameId: frame.frameId,
          stage: 'validation',
          code: 'NEW_FRAME_NOT_IN_SNAPSHOT',
          message: 'New frame is outside frozen snapshot membership; start a fresh query to include it',
        });
        continue;
      }
      const result = frame.result as { valid?: boolean; fingerprint?: string } | undefined;
      if (!result?.valid || result.fingerprint !== snapshot.fingerprints.get(frame.frameId))
        addFrameIssue(results.frameDiagnostics, {
          frameId: frame.frameId,
          stage: 'validation',
          code: 'STALE_DOCUMENT',
          message: 'Document, route, revision, or frame membership differs from the snapshot; frame omitted',
        });
      else valid.add(frame.frameId);
    }
    for (const frameId of snapshot.fingerprints.keys()) {
      if (
        !results.some((r) => r.frameId === frameId) &&
        !results.frameDiagnostics.issues.some((i) => i.frameId === frameId)
      )
        addFrameIssue(results.frameDiagnostics, {
          frameId,
          stage: 'validation',
          code: 'FRAME_MISSING',
          message: 'Snapshot frame was not found during validation; its elements are omitted',
        });
    }
    return { valid, report: results.frameDiagnostics };
  }

  // ══════════════════════════ set_files（交互） ══════════════════════════

  async runSetFiles(input: Params, context?: ToolExecutionContext): Promise<ToolResult> {
    const state: UploadExecutionState = {
      validated: false,
      phase: 'validate',
      dispatched: false,
      loaded: false,
      method: 'injected',
      tempIds: [],
    };
    /** 本次执行的取消信号（由 withGuiCancellation 提供）：失败定性时要区分「被取消」。 */
    let activeSignal: AbortSignal | undefined;
    try {
      const plan = this.validateSetFilesInput(input, context);
      state.validated = true;
      return await withGuiCancellation(
        context?.requestId,
        (signal) => {
          activeSignal = signal;
          return exclusiveText(
            () => this.executeSetFiles(plan, state, signal, context),
            8000,
            signal,
          );
        },
      );
    } catch (error) {
      return this.setFilesFailure(error, state, activeSignal?.aborted === true);
    } finally {
      // 临时文件零残留：无论成败、无论从哪一步退出。
      await Promise.allSettled(state.tempIds.splice(0).map((id) => cleanupTempFile(id)));
    }
  }

  /** 参数门（纯校验，零浏览器 / 工作区访问）：形态错误在触碰任何东西之前拦下。 */
  private validateSetFilesInput(input: Params, context?: ToolExecutionContext): UploadPlan {
    const allowed = new Set(['action', ...ALLOWED_PARAMS.set_files]);
    const stray = Object.keys(input).filter((key) => !allowed.has(key));
    if (stray.length)
      throw new UploadFailure(
        'INVALID_ARGUMENT',
        'validate',
        `存在不属于 action="set_files" 的参数：${stray.join(', ')}。set_files 仅接受 ${[...allowed].join('、')}`,
      );
    if (input.confirm !== undefined && typeof input.confirm !== 'boolean')
      throw new UploadFailure('INVALID_ARGUMENT', 'validate', 'confirm 必须为布尔值');
    if (typeof input.description !== 'string' || !input.description.trim())
      throw new UploadFailure('INVALID_ARGUMENT', 'validate', 'description 必须说明目标与意图');
    if (input.description.length > DESCRIPTION_MAX_LEN)
      throw new UploadFailure('INVALID_ARGUMENT', 'validate', `description 超过 ${DESCRIPTION_MAX_LEN} 字符上限`);
    if (typeof input.elementId !== 'string' || !ANX_ELEMENT_ID.test(input.elementId))
      throw new UploadFailure(
        'INVALID_ARGUMENT',
        'validate',
        `elementId 必须原样复制 browser_upload(action="scan") 返回的凭证（形如 anx:<tabId>:<随机标识>:<序号>），收到 ${JSON.stringify(input.elementId)?.slice(0, 80)}`,
      );
    if (input.frameId !== undefined && (!Number.isSafeInteger(input.frameId) || input.frameId < 0))
      throw new UploadFailure('INVALID_ARGUMENT', 'validate', 'frameId 必须是非负整数');
    if (
      !Array.isArray(input.paths) ||
      !input.paths.length ||
      input.paths.length > PATHS_MAX ||
      input.paths.some((path) => typeof path !== 'string' || !path || path.length > PATH_MAX_LEN)
    )
      throw new UploadFailure(
        'INVALID_ARGUMENT',
        'validate',
        `paths 必须是 1-${PATHS_MAX} 个非空的工作区相对路径字符串（如 inputs/简历.pdf）`,
      );
    const paths = input.paths as string[];
    const duplicated = paths.find((path, index) => paths.indexOf(path) !== index);
    if (duplicated !== undefined)
      throw new UploadFailure(
        'INVALID_ARGUMENT',
        'validate',
        `paths 含重复路径 ${JSON.stringify(duplicated)}——同一文件装两遍会被网站当成两个上传，请去重后重试`,
      );
    let chatId: string;
    try {
      chatId = requireWorkspaceChatId(context?.chatId);
    } catch (error) {
      throw new UploadFailure(
        'WORKSPACE_CONTEXT_REQUIRED',
        'validate',
        `set_files 从会话工作区读文件，需要在聊天会话内调用（${readableTextError(error).replace(/^\[WORKSPACE_CONTEXT_REQUIRED\]\s*/, '')}）`,
      );
    }
    return {
      elementId: input.elementId as string,
      ...(input.frameId !== undefined ? { frameId: input.frameId } : {}),
      ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
      paths,
      chatId,
      // 隐私敏感：文件不落盘（下载目录可能被云同步/扫描），只在内存里传给页面。
      sensitive: input.confirm === true,
    };
  }

  /**
   * 工作区预检：只读清单与元数据，不读字节、不碰页面。
   * 必须先于任何页面交互——路径写错不该先在页面上点出一片状态再失败。
   */
  private async resolveWorkspaceFiles(
    chatId: string,
    paths: string[],
    signal?: AbortSignal,
  ): Promise<WorkspaceUploadFile[]> {
    let entries;
    try {
      entries = await readWorkspaceSnapshot(chatId, signal);
    } catch (error) {
      signal?.throwIfAborted();
      throw new UploadFailure('WORKSPACE_READ_FAILED', 'workspace', `读取工作区清单失败：${this.workspaceErrorText(error)}`);
    }
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    return paths.map((rawPath) => {
      let path: string;
      try {
        // 路径校验沿用 file_util 的同一套（无绝对路径出口、无目录穿越、不得带首尾空白）。
        path = parseWorkspaceFilePath(rawPath);
      } catch (error) {
        signal?.throwIfAborted();
        throw new UploadFailure('INVALID_PATH', 'workspace', this.workspaceErrorText(error));
      }
      const entry = byPath.get(path);
      if (!entry)
        throw new UploadFailure(
          'FILE_NOT_FOUND',
          'workspace',
          `工作区中没有 ${JSON.stringify(path)}。下一步：file_util(action="list") 盘点核对路径拼写；文件尚未导入时请用户在聊天里上传附件（落在 inputs/），或先用脚本/工具生成后再上传`,
        );
      if (entry.link)
        throw new UploadFailure('INVALID_PATH', 'workspace', `${JSON.stringify(path)} 是符号链接，不是普通文件——请指向普通文件`);
      if (!entry.blob)
        throw new UploadFailure(
          'INVALID_PATH',
          'workspace',
          `${JSON.stringify(path)} 是目录，不是文件——请指向目录下的具体文件（file_util(action="list", path=${JSON.stringify(path)}) 可盘点子项）`,
        );
      if (entry.blob.size > WORKSPACE_MAX_FILE_BYTES)
        throw new UploadFailure(
          'FILE_TOO_LARGE',
          'workspace',
          `${JSON.stringify(path)} 有 ${entry.blob.size} 字节，超过工作区单文件 ${WORKSPACE_MAX_FILE_BYTES / 1024 / 1024}MB 上限`,
        );
      const name = path.slice(path.lastIndexOf('/') + 1);
      return {
        path,
        name,
        size: entry.blob.size,
        mime: entry.blob.type || mimeOfWorkspaceFile(name),
        ...(typeof entry.mtime === 'number' && Number.isFinite(entry.mtime) ? { lastModified: entry.mtime } : {}),
        blob: entry.blob,
      };
    });
  }

  /** 工作区层错误 → 可读文案（内部的 [WORKSPACE_*] 前缀由 UploadFailure 的错误码取代）。 */
  private workspaceErrorText(error: unknown): string {
    if (error instanceof WorkspaceOperationError) return error.message.replace(/^\[WORKSPACE_[A-Z_]+\]\s*/, '');
    return readableTextError(error);
  }

  /** 主流程：工作区预检 → 定位 tab/frame → 判定落点 → 三级阶梯装载。 */
  private async executeSetFiles(
    plan: UploadPlan,
    state: UploadExecutionState,
    signal: AbortSignal | undefined,
    context: ToolExecutionContext | undefined,
  ): Promise<ToolResult> {
    state.phase = 'workspace';
    const files = await this.resolveWorkspaceFiles(plan.chatId, plan.paths, signal);

    state.phase = 'resolve';
    const target = await resolveTabTarget({
      tabId: plan.tabId,
      tool: BROWSER_UPLOAD_TOOL_ID,
      context,
    });
    if (!target.ok) throw new UploadFailure(codeOf(target.error, 'TARGET_UNAVAILABLE'), 'resolve', target.error);
    const tab = await textTab(context);
    // 固定已解析的标签页：显式 tabId 已完成校验与切换，此后一切操作都落在它上面。
    const tabId = target.tabId;
    const referenceTab = Number(ANX_ELEMENT_ID.exec(plan.elementId)![1]);
    if (referenceTab !== tabId)
      throw new UploadFailure(
        'WRONG_TAB',
        'resolve',
        `该引用属于标签页 ${referenceTab}，当前活动页是 ${tab.id}。传 tabId=${referenceTab} 重试（会自动切换到该页），或重新 scan 后使用新凭证。`,
      );
    let frameId = plan.frameId;
    if (frameId === undefined) {
      const resolution = await resolveElementFrame(tabId, plan.elementId, { context });
      const frameFailure = describeFrameResolutionFailure(resolution, plan.elementId);
      if (resolution.status !== 'resolved')
        throw new UploadFailure(codeOf(frameFailure, 'FRAME_NOT_RESOLVED'), 'resolve', frameFailure);
      frameId = resolution.frameId;
    }
    state.frameId = frameId;

    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    const deadline = Date.now() + Math.min(LOAD_BASE_BUDGET_MS + Math.ceil(totalBytes / 1_048_576) * LOAD_MS_PER_MB, LOAD_MAX_BUDGET_MS);
    const tabUrl = tab.url;
    /** 每一步页面交互前的统一前置检查：未取消、未超时、标签页与文档未变。 */
    const check = async (): Promise<void> => {
      if (signal?.aborted) throw new UploadFailure('CANCELLED', state.phase, '上传已停止，先观察页面现状');
      if (Date.now() > deadline) throw new UploadFailure('TIMEOUT', state.phase, '上传超时，先观察页面现状');
      const current = await browserChrome(context).tabs.get(tabId).catch(() => undefined);
      if (!current || current.id !== tabId || current.url !== tabUrl)
        throw new UploadFailure('TARGET_CHANGED', state.phase, '标签页或页面已变化，上传停止');
    };
    const ctx: LoadContext = {
      tabId,
      frameId,
      files,
      token: crypto.randomUUID().replace(/-/g, ''),
      state,
      signal,
      context,
      check,
      sensitive: plan.sensitive,
    };
    if (plan.sensitive) state.nativeFallbackReason = SENSITIVE_NO_DISK_REASON;

    const resolved = await this.resolveTarget(ctx, plan.elementId, 'resolve');
    switch (resolved.kind) {
      // ── 落点一：纯拖拽区（没有 input、也不可点击）→ 只能拖放装载 ──
      case 'drop': {
        // 先不点击、不落盘地找找目标子树里是否藏着 input（封闭影子树包壳的组件
        // 把 input 藏在扩展注入侧看不见的地方）：找到就直接原生装载。
        const hidden = ctx.sensitive ? undefined : await this.probeHiddenInput(ctx, resolved.path);
        if (hidden !== undefined) {
          const native = await this.loadNativeThroughHiddenInput(ctx, hidden);
          if (native) return native;
        }
        this.noteNativeFallback(state, 'DROPZONE_NO_INPUT：目标是没有 file input 的拖放面，只能派发合成拖放事件');
        state.method = 'injected';
        state.phase = 'load';
        return await this.loadByInjection(ctx, 'drop', resolved.dropElementId);
      }

      // ── 落点二：目标已是 file input → 原生直达，前置不满足再回退 ──
      case 'input': {
        if (files.length > 1 && !resolved.fingerprint.multiple)
          throw new UploadFailure(
            'INVALID_TARGET',
            'resolve',
            '该 file input 不支持多选（multiple=false），但传入了多个文件；一次只装一个，或改选支持多选的控件。',
          );
        state.phase = 'stage';
        await check();
        const staged = await this.stageFiles(ctx);
        if (staged) {
          state.method = 'native';
          const native = await this.loadNativeDirect(ctx, staged, resolved, true);
          if (native) return native;
        }
        state.method = 'injected';
        state.phase = 'load';
        return await this.loadByInjection(ctx, 'commit', resolved.inputElementId);
      }

      // ── 落点三：按钮 / 可点击壳且暂无 input → 诱导后装载 ──
      case 'activatable': {
        // 同上：input 可能就藏在目标子树（封闭影子树）里，先找、找到就不必点击
        const hidden = ctx.sensitive ? undefined : await this.probeHiddenInput(ctx, resolved.path);
        if (hidden !== undefined) {
          const native = await this.loadNativeThroughHiddenInput(ctx, hidden);
          if (native) return native;
        }
        state.phase = 'stage';
        await check();
        // 原生诱导要求文件先就位：页面打开选择器的瞬间就要能代填。
        const staged = await this.stageFiles(ctx);
        state.phase = 'induce';
        return await this.induceAndLoad(ctx, resolved.activationElementId, plan.elementId, resolved.path, staged);
      }

      default:
        throw new UploadFailure('INJECTION_NO_RESULT', 'resolve', '目标判定返回了无法识别的结果；请重新 browser_upload(action="scan")。');
    }
  }

  /** 页面侧目标判定（注入目标 frame 的隔离世界；判定逻辑只在荷载里有一份）。 */
  private async resolveTarget(
    ctx: LoadContext,
    elementId: string,
    phase: UploadTargetPhase,
  ): Promise<ResolvedTarget> {
    const phaseForFailure: UploadPhase = phase === 'resolve' ? 'resolve' : 'induce';
    let results;
    try {
      results = await boundedText(
        executeScriptBounded(
          {
            target: { tabId: ctx.tabId, frameIds: [ctx.frameId] },
            world: 'ISOLATED',
            func: resolveUploadTargetPayload,
            args: [phase, elementId, ctx.token],
          },
          undefined,
          ctx.signal,
          ctx.context,
        ),
        '解析上传目标',
      );
    } catch (error) {
      ctx.signal?.throwIfAborted();
      const message = readableTextError(error);
      throw new UploadFailure(codeOf(message, 'INJECTION_FAILED'), phaseForFailure, message);
    }
    const value = results[0]?.result as UploadTargetResolution | undefined;
    if (results.length !== 1 || !value)
      throw new UploadFailure(
        'INJECTION_NO_RESULT',
        phaseForFailure,
        '目标 frame 未返回解析结果，无法确认页面状态；请先重新 browser_upload(action="scan")。',
      );
    if (!value.ok) throw new UploadFailure(value.code, phaseForFailure, value.error);
    return value;
  }

  /**
   * 把全部文件落成临时文件。任何一个失败即整体放弃原生通道并清理已落盘的。
   * 并行执行：浏览器对部分类型的下载安全检查可到 7–11 秒，串行会让多文件
   * 装载成倍变慢。
   * @returns 全部就位时返回暂存信息；不可用时返回 undefined，原因记在 state 上。
   */
  private async stageFiles(ctx: LoadContext): Promise<StagedLoad | undefined> {
    const { state, signal } = ctx;
    // 隐私敏感：文件只在内存里传递。原生通道的「内部降级备注」不阻止再次落盘尝试
    //（例如深搜发现歧义后仍要为诱导点击准备文件）。
    if (ctx.sensitive) return undefined;
    const outcomes: Array<{ file: WorkspaceUploadFile; result: MaterializeResult }> = [];
    try {
      await Promise.all(
        ctx.files.map(async (file, index) => {
          const bytes = new Uint8Array(await file.blob.arrayBuffer());
          signal?.throwIfAborted();
          const result = await materializeTempFile(
            bytes,
            file.name,
            Date.now() + STAGE_BASE_BUDGET_MS + Math.ceil(file.size / 1_048_576) * STAGE_MS_PER_MB,
            signal,
          );
          // 成功一个登记一个：中途失败时已落盘的也能被收尾清理。
          if (result.ok) state.tempIds.push(result.temp.downloadId);
          // 按文件下标存放：暂存路径必须与文件清单一一对应（装载后要逐个核对名字与字节数）
          outcomes[index] = { file, result };
        }),
      );
    } catch (error) {
      signal?.throwIfAborted();
      this.noteNativeFallback(state, `STAGING_FAILED：${readableTextError(error)}`);
      return undefined;
    }
    type StagedOutcome = { file: WorkspaceUploadFile; result: MaterializeResult };
    const failed = outcomes.find(
      (outcome): outcome is StagedOutcome & { result: Extract<MaterializeResult, { ok: false }> } =>
        !!outcome && !outcome.result.ok,
    );
    if (!failed) {
      return {
        temps: outcomes.map((outcome) => (outcome!.result as Extract<MaterializeResult, { ok: true }>).temp),
        expected: ctx.files.map((file) => ({ name: file.name, size: file.size })),
      };
    }
    const reason = `${failed.result.code}（${failed.file.name}）：${failed.result.reason}`;
    await Promise.allSettled(state.tempIds.splice(0).map((id) => cleanupTempFile(id)));
    this.noteNativeFallback(state, reason);
    return undefined;
  }

  /**
   * 把一条原因追加到「原生通道内部为什么降级」的记录上（结果里原样带给模型）。
   * 同一条原因只记一次：多步流程里可能对同一次失败重复经过这里。
   */
  private noteNativeFallback(state: UploadExecutionState, reason: string): void {
    if (state.nativeFallbackReason?.includes(reason)) return;
    state.nativeFallbackReason = state.nativeFallbackReason
      ? `${state.nativeFallbackReason}；${reason}`
      : reason;
  }

  /**
   * 深搜：目标子树里是否恰好藏着一个 file input。
   *
   * 封闭影子树包壳的上传组件（Web Component）把 input 藏在扩展注入侧看不见的
   * 地方——manifest 没有 dom 权限时 `chrome.dom.openOrClosedShadowRoot` 不存在，
   * 目标判定只能看到宿主/容器。CDP 的 DOM 域不受此限：这里「不点击地」搜一遍，
   * 找到唯一 input 就能直接原生装载，既不必诱导点击，也不必退回合成事件。
   *
   * @returns 唯一候选的 backendNodeId；没有 / 有歧义 / 调试器不可用时返回 undefined
   */
  private async probeHiddenInput(
    ctx: LoadContext,
    path: UploadPierceStep[] | null,
  ): Promise<number | undefined> {
    const { tabId, frameId, state, signal, context } = ctx;
    if (!path || !path.length) return undefined;
    try {
      await attachDebugger(tabId, context);
      const frame = await resolveCdpFrameId(tabId, frameId, context);
      const target = await locateNodeByPath(tabId, frame, path, context);
      const search = await findFileInputWithin(tabId, target, context);
      if (!search.searched) {
        this.noteNativeFallback(state, `HIDDEN_INPUT_SEARCH_FAILED：${search.error}`);
        return undefined;
      }
      if (search.found.length === 1) return search.found[0].backendNodeId;
      if (search.found.length > 1)
        this.noteNativeFallback(
          state,
          `HIDDEN_INPUT_AMBIGUOUS：目标子树内有 ${search.found.length} 个 file input，无法判定归属；改由页面自己的选择器决定`,
        );
      return undefined;
    } catch (error) {
      signal?.throwIfAborted();
      if (this.isUncertainLoad(error)) throw error;
      this.noteNativeFallback(state, this.nativeReason(error, '无法搜索目标子树'));
      return undefined;
    }
  }

  /**
   * 对深搜找到的 input 走原生装载：落盘 → setFileInputFiles → 回读。
   * 返回 undefined 表示前置不满足、可安全回退（原因记在 state 上）。
   */
  private async loadNativeThroughHiddenInput(
    ctx: LoadContext,
    backendNodeId: number,
  ): Promise<ToolResult | undefined> {
    const { state } = ctx;
    state.phase = 'stage';
    await ctx.check();
    const staged = await this.stageFiles(ctx);
    if (!staged) return undefined;
    state.method = 'native';
    const native = await this.loadNativeByBackendNodeId(ctx, staged, backendNodeId);
    if (!native) state.method = 'injected';
    return native;
  }

  /** 原生模块的错误 → 「可回退原因」文案。 */
  private nativeReason(error: unknown, fallback: string): string {
    if (error instanceof UploadNativeError) return error.message;
    const message = readableTextError(error);
    return codeOf(message, '') ? message : `${fallback}（${message}）`;
  }

  /** 该错误是否意味着「文件可能已经交给页面」——是则不得回退重装。 */
  private isUncertainLoad(error: unknown): boolean {
    return error instanceof UploadNativeError && error.loaded;
  }

  /**
   * 原生直达：映射 frame → DOM 域定位 → setFileInputFiles → 回读。
   * 返回 undefined 表示装载前的前置失败、可安全回退注入（原因记在 state 上）。
   */
  private async loadNativeDirect(
    ctx: LoadContext,
    staged: StagedLoad,
    resolved: ResolvedInput,
    allowLabelActivation: boolean,
  ): Promise<ToolResult | undefined> {
    const { tabId, frameId, state, signal, context } = ctx;
    let backendNodeId: number;
    try {
      await attachDebugger(tabId, context);
      const frame = await resolveCdpFrameId(tabId, frameId, context);
      backendNodeId = await locateFileInput(tabId, frame, resolved.path || [], resolved.fingerprint, context);
    } catch (error) {
      signal?.throwIfAborted();
      if (this.isUncertainLoad(error)) throw error;
      this.noteNativeFallback(state, this.nativeReason(error, '原生通道无法定位目标控件'));
      // 直达定位不到（如子 frame 的 URL 链有歧义）：隐藏 input 若有已渲染的
      // label，改走「点 label → 选择器事件」——那条路不需要 frame 映射与选择器。
      if (allowLabelActivation && resolved.activationElementId)
        return await this.loadNativeThroughLabel(ctx, staged, resolved.activationElementId);
      return undefined;
    }
    return await this.loadNativeByBackendNodeId(ctx, staged, backendNodeId);
  }

  /** 可信点击 label 代理面 → 页面打开该 label 关联 input 的选择器 → 用事件给出的节点代填。 */
  private async loadNativeThroughLabel(
    ctx: LoadContext,
    staged: StagedLoad,
    activationElementId: string,
  ): Promise<ToolResult | undefined> {
    const { tabId, frameId, state, signal, context } = ctx;
    const note = (reason: string): void => this.noteNativeFallback(state, reason);
    let capture: FileChooserCapture;
    try {
      capture = await FileChooserCapture.start(tabId, context);
      await capture.arm();
    } catch (error) {
      signal?.throwIfAborted();
      note(this.nativeReason(error, '无法武装文件选择器拦截'));
      return undefined;
    }
    try {
      try {
        await ctx.check();
        state.dispatched = true;
        await activateTrusted(tabId, frameId, activationElementId, context);
      } catch (error) {
        signal?.throwIfAborted();
        // 明确没有派发出去（不可见/被遮挡/坐标不可换算）才撤回；超时则保持「已触碰」。
        if (!isTimeoutError(error)) state.dispatched = false;
        note(this.nativeReason(error, '可信点击无法派发'));
        return undefined;
      }
      const chooser = await capture.waitForOpened(FILE_CHOOSER_WAIT_MS);
      if (!chooser) {
        note('CHOOSER_NOT_OPENED：点击 label 后页面没有打开文件选择器');
        return undefined;
      }
      if (!chooser.backendNodeId) {
        note('PICKER_UNSUPPORTED：页面打开的不是 <input type=file> 的文件选择器（可能是 File System Access API），无法代填');
        return undefined;
      }
      return await this.loadNativeByBackendNodeId(ctx, staged, chooser.backendNodeId, capture);
    } finally {
      await capture.dispose().catch(() => undefined);
    }
  }

  /** 对一个已知的 backendNodeId 做 `DOM.setFileInputFiles` + 回读（先核对节点身份与多选能力）。 */
  private async loadNativeByBackendNodeId(
    ctx: LoadContext,
    staged: StagedLoad,
    backendNodeId: number,
    capture?: FileChooserCapture,
  ): Promise<ToolResult | undefined> {
    const { tabId, state, signal, context } = ctx;
    /**
     * 直达路径（未经点击进来）才有权把 dispatched 撤回：经由可信点击进来的路径，
     * 点击本身已经改变了页面状态，装载失败也必须如实报「已触碰」。
     */
    const mayRevertDispatch = !capture && !state.dispatched;
    try {
      const attrs = await verifyFileInput(tabId, backendNodeId, context);
      if (staged.expected.length > 1 && attrs.multiple === undefined)
        throw new UploadFailure(
          'INVALID_TARGET',
          'load',
          '目标 file input 不支持多选（multiple=false），但传入了多个文件；一次只装一个，或改选支持多选的控件。',
        );
      await ctx.check();
      state.phase = 'load';
      state.dispatched = true;
      const native = await setFilesNative(
        tabId,
        backendNodeId,
        staged.temps.map((temp) => temp.path),
        staged.expected,
        context,
      );
      if (!native.ok) {
        // 命令明确失败且回读对不上 = 未装载。
        if (mayRevertDispatch) state.dispatched = false;
        this.noteNativeFallback(state, native.reason);
        return undefined;
      }
      capture?.markFulfilled();
      state.loaded = true;
      return this.nativeSuccess(ctx, native, !!capture);
    } catch (error) {
      signal?.throwIfAborted();
      if (this.isUncertainLoad(error) || error instanceof UploadFailure) throw error;
      if (mayRevertDispatch && !state.loaded) state.dispatched = false;
      this.noteNativeFallback(state, this.nativeReason(error, '原生装载失败'));
      return undefined;
    }
  }

  /** 原生成功结果（回读只如实转述：命令成功即文件已交给 input 并派发了可信事件）。 */
  private nativeSuccess(ctx: LoadContext, native: NativeLoadSuccess, viaChooser: boolean): ToolResult {
    const induced = ctx.induced === true || viaChooser;
    const readbackNote =
      native.readback === 'matched'
        ? 'input.files 回读一致。'
        : native.readback === 'cleared_by_page'
          ? '页面读取后已清空 input（常见行为）。'
          : native.readback === 'changed_by_page'
            ? '页面在处理时替换了 input 中的文件列表。'
            : '';
    return this.createSuccessResponse(
      {
        outcome: 'files_set',
        method: 'native',
        nativeEvents: true,
        target: { kind: 'input', frameId: ctx.frameId, induced },
        files: native.files,
        readback: native.readback,
        ...(ctx.state.nativeFallbackReason ? { nativeNotes: ctx.state.nativeFallbackReason } : {}),
      },
      `浏览器原生装载完成（可信事件，等价于真实用户选择文件），input 已收到 ${native.files.length} 个文件。${readbackNote}` +
        '业务接收请观察页面回显（文件名/进度）。',
    );
  }

  /**
   * 诱导并装载：按钮 / 可点击壳且暂无 input 时的完整流程。
   * @param activationElementId 真正被点击的元素（按钮本身，或拖放区里内嵌的「选择文件」）
   * @param rowElementId scan 返回的那一行（差分时以它为基准找「点击后才出现」的控件）
   * @param rowPath 那一行的跨影子根定位路径（点击后深搜封闭影子树用）
   */
  private async induceAndLoad(
    ctx: LoadContext,
    activationElementId: string,
    rowElementId: string,
    rowPath: UploadPierceStep[] | null,
    staged: StagedLoad | undefined,
  ): Promise<ToolResult> {
    const { tabId, frameId, state, signal, context } = ctx;
    // 点击前快照：collect 阶段靠它做前后差分。此后拿到的控件都是诱导产物。
    ctx.induced = true;
    await this.resolveTarget(ctx, rowElementId, 'arm');
    let capture: FileChooserCapture | undefined;
    if (staged) {
      try {
        await attachDebugger(tabId, context);
        capture = await FileChooserCapture.start(tabId, context);
        await capture.arm();
      } catch (error) {
        signal?.throwIfAborted();
        capture = undefined;
        this.noteNativeFallback(state, this.nativeReason(error, '无法武装文件选择器拦截'));
      }
    }
    let trustedClicked = false;
    try {
      if (staged && capture) {
        // ① 可信点击（带用户激活）→ 等页面自己打开选择器
        try {
          await ctx.check();
          state.dispatched = true;
          trustedClicked = true;
          await activateTrusted(tabId, frameId, activationElementId, context);
        } catch (error) {
          signal?.throwIfAborted();
          // 明确没有派发出去才降级为合成点击；超时则不知道点没点，不再补点
          //（补点可能把刚打开的面板再切回去）。
          if (!isTimeoutError(error)) {
            state.dispatched = false;
            trustedClicked = false;
          }
          this.noteNativeFallback(state, this.nativeReason(error, '可信点击无法派发'));
        }
        if (trustedClicked) {
          const chooser = await capture.waitForOpened(FILE_CHOOSER_WAIT_MS);
          if (chooser?.backendNodeId) {
            const loaded = await this.loadNativeByBackendNodeId(ctx, staged, chooser.backendNodeId, capture);
            if (loaded) return loaded;
          } else if (chooser) {
            this.noteNativeFallback(
              state,
              'PICKER_UNSUPPORTED：页面打开的不是 <input type=file> 的文件选择器（可能是 File System Access API），无法代填',
            );
          } else {
            this.noteNativeFallback(state, 'CHOOSER_NOT_OPENED：点击后页面没有打开文件选择器');
          }
        }
      }
      if (!state.dispatched) {
        // ② 合成点击：没有用户激活，打不开系统选择器，但足以让页面把 input 挂出来。
        await ctx.check();
        state.dispatched = true;
        await this.resolveTarget(ctx, activationElementId, 'click');
      }
      // ③ 差分：只认点击之后才出现的 input / 拖放面
      const collected = await this.resolveTarget(ctx, rowElementId, 'collect');
      if (collected.kind === 'drop') return await this.loadByInjection(ctx, 'drop', collected.dropElementId);
      if (collected.kind === 'input') {
        if (ctx.files.length > 1 && !collected.fingerprint.multiple)
          throw new UploadFailure(
            'INVALID_TARGET',
            'load',
            '点击后出现的 file input 不支持多选（multiple=false），但传入了多个文件；一次只装一个。',
          );
        if (staged) {
          state.method = 'native';
          const loaded = await this.loadNativeDirect(ctx, staged, collected, false);
          if (loaded) return loaded;
        }
        state.method = 'injected';
        return await this.loadByInjection(ctx, 'commit', collected.inputElementId);
      }
      // 页面可能在 await 之后才打开选择器：即将报「未装载」之前再等一个窗口，
      // 并由 dispose 取消它——不让一次晚到的选择器变成晾在用户屏幕上的系统对话框。
      // 只有可信点击（带用户激活）才可能打开选择器；合成点击不必白等。
      if (trustedClicked && capture && !capture.opened) {
        const late = await capture.waitForOpened(FILE_CHOOSER_WAIT_MS);
        if (late?.backendNodeId && staged) {
          const loaded = await this.loadNativeByBackendNodeId(ctx, staged, late.backendNodeId, capture);
          if (loaded) return loaded;
        }
      }
      // 注入侧在点击后什么都没看到：input 可能这次才挂进封闭影子树（注入侧看不见，
      // 点击前的深搜时它还不存在）——最后再用 CDP 深搜一次目标子树。
      const lateHidden = staged && rowPath ? await this.probeHiddenInput(ctx, rowPath) : undefined;
      if (staged && lateHidden !== undefined) {
        state.method = 'native';
        const loaded = await this.loadNativeByBackendNodeId(ctx, staged, lateHidden);
        if (loaded) return loaded;
        state.method = 'injected';
      }
      throw new UploadFailure(
        'INDUCE_INCONCLUSIVE',
        'induce',
        '已向目标派发点击，但页面没有出现可装载的上传控件。页面可能先打开了上传面板或菜单：' +
          '重新 browser_upload(action="scan")，对新的凭证调用 set_files；不要对同一凭证重复点击。',
      );
    } finally {
      await capture?.dispose().catch(() => undefined);
    }
  }

  /** 注入通道：分块传字节 → input 赋值（commit）或拖放序列（drop）。 */
  private async loadByInjection(ctx: LoadContext, mode: 'commit' | 'drop', elementId: string): Promise<ToolResult> {
    const { tabId, frameId, files, token, state, signal, context } = ctx;
    const specs: UploadPayloadSpec[] = files.map((file) => ({
      name: file.name,
      size: file.size,
      mime: file.mime,
      ...(file.lastModified !== undefined ? { lastModified: file.lastModified } : {}),
    }));
    const run = (args: Parameters<typeof setFileInputPayload>, label: string) =>
      boundedText(
        executeScriptBounded(
          { target: { tabId, frameIds: [frameId] }, world: 'ISOLATED', func: setFileInputPayload, args: [...args] },
          undefined,
          signal,
          context,
        ),
        label,
      );
    const cleanup = (): Promise<unknown> => run(['cleanup', token, 0, '', '', []], '清理暂存字节').catch(() => undefined);
    /** 取荷载的结构化错误；帧缺失/无返回值一律按「结果未知」处理。 */
    const payloadError = (results: unknown[], notReturned: string): string | null => {
      const value = (results as Array<{ result?: { error?: string } }>)[0]?.result;
      if (results.length !== 1 || !value || typeof value !== 'object') return `INJECTION_NO_RESULT：${notReturned}`;
      return typeof value.error === 'string' && value.error ? value.error : null;
    };
    try {
      for (let index = 0; index < files.length; index++) {
        const bytes = new Uint8Array(await files[index].blob.arrayBuffer());
        signal?.throwIfAborted();
        for (const chunk of base64ChunksOf(bytes)) {
          await ctx.check();
          state.phase = 'stage';
          const error = payloadError(
            await run(['append', token, index, chunk, '', []], '传输文件字节'),
            '目标 frame 未确认收到文件字节，未装载任何文件。',
          );
          if (error) throw new UploadFailure(codeOf(error, 'TRANSFER_FAILED'), 'stage', error);
        }
      }
      await ctx.check();
      state.phase = 'load';
      state.dispatched = true;
      const results = await run([mode, token, 0, '', elementId, specs], mode === 'drop' ? '派发拖放' : '装载文件');
      const value = (results as Array<Record<string, unknown>>)[0]?.result as
        | ({ error?: string; outcome?: string; files?: ExpectedFile[]; readback?: string; message?: string } | undefined)
        | undefined;
      if (results.length !== 1 || !value)
        throw new UploadFailure(
          'INJECTION_NO_RESULT',
          'load',
          '目标 frame 未返回装载结果，无法确认是否执行；请先观察页面现状（文件名/进度回显）。重新 scan 不能修复注入故障。',
        );
      if (value.error) {
        // 荷载的每个错误分支都发生在触碰目标之前（坏块/失效引用/非 input/赋值被拒）。
        state.dispatched = false;
        throw new UploadFailure(codeOf(value.error, 'UPLOAD_FAILED'), 'load', value.error);
      }
      state.loaded = true;
      const outcome = mode === 'drop' ? 'files_dropped' : 'files_set';
      return this.createSuccessResponse(
        {
          outcome,
          method: 'injected',
          target: {
            kind: mode === 'drop' ? 'dropzone' : 'input',
            frameId,
            induced: ctx.induced === true,
          },
          files: Array.isArray(value.files) ? value.files : specs.map((spec) => ({ name: spec.name, size: spec.size })),
          ...(mode === 'commit' ? { readback: typeof value.readback === 'string' ? value.readback : 'matched' } : {}),
          ...(state.nativeFallbackReason ? { nativeFallbackReason: state.nativeFallbackReason } : {}),
        },
        typeof value.message === 'string' && value.message
          ? value.message
          : mode === 'drop'
            ? '拖放序列已派发；业务接收请观察页面回显（上传进度/文件名）。'
            : '文件已装载；业务接收请观察页面回显（文件名/进度）。',
      );
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  /** 失败定性：与 browser_interact / browser_input 同构的三分类（改参数 / 改前置 / 先观察）。 */
  private setFilesFailure(error: unknown, state: UploadExecutionState, cancelled: boolean): ToolResult {
    const failure = error instanceof UploadFailure ? error : undefined;
    const rawMessage = failure ? failure.message : readableTextError(error);
    const phase = failure?.phase ?? state.phase;
    const uncertain = state.loaded || state.dispatched;
    const outcome = uncertain ? 'unknown' : 'not_dispatched';
    const code = cancelled ? 'CANCELLED' : codeOf(rawMessage, uncertain ? 'UPLOAD_UNCERTAIN' : 'UPLOAD_FAILED');
    const message = cancelled ? `CANCELLED：上传已取消（${outcome === 'unknown' ? '动作可能已部分生效' : '未装载任何文件'}）` : rawMessage;
    const errorKind = !state.validated ? 'INVALID_ARGUMENT' : uncertain ? 'EXECUTION_UNCERTAIN' : 'PRECONDITION_FAILED';
    return {
      ...this.createErrorResponse(
        outcome === 'unknown'
          ? '上传动作已发出但未确认装载；请先观察页面现状（文件名/进度回显），不要直接重试'
          : '未装载任何文件；请按错误提示修正后重试',
        new Error(message),
      ),
      data: {
        outcome,
        errorKind,
        cause: { errorCode: code, phase },
        method: state.method,
        ...(state.frameId !== undefined ? { frameId: state.frameId } : {}),
        ...(state.nativeFallbackReason ? { nativeFallbackReason: state.nativeFallbackReason } : {}),
      },
    };
  }
}

/** 导出工具实例 */
export const browserUploadTool = new BrowserUploadTool();
