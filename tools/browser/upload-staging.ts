/**
 * 上传暂存：工作区字节 → 磁盘临时文件（返回绝对路径）。
 *
 * 为什么存在：CDP `DOM.setFileInputFiles` 只接受磁盘路径（Blink 走
 * SetFilesFromPaths），而工作区字节只存在于 IndexedDB 的 Blob 里。原生上传通道
 * 必须先把字节落成真实文件，装载完立即删除。
 *
 * ==================== 两条字节交付通路（实测结论） ====================
 *
 * MV3 service worker（工具运行处）既没有 `URL.createObjectURL` 也没有
 * `Worker`，拿不到可下载的 blob URL。可用通路只有两条：
 *
 *   1. **offscreen blob**（首选，任意大小）：经 BroadcastChannel 把 Blob 交给
 *      扩展的 offscreen 文档（结构化克隆 = 句柄传递，零拷贝），由它签发
 *      blob URL。48MB 落盘实测 ~230ms。
 *   2. **data URL**（回退，≤16MB）：离屏宿主不可用时在 service worker 里把
 *      字节编码成 data URL 直接下载。有 4/3 体积的字符串开销，只用于小文件。
 *
 * ==================== 文件名纪律（实测结论） ====================
 *
 * 网站看到的文件名就是落盘路径的最后一段，所以临时文件的 basename **必须**
 * 逐字符等于工作区文件名，任何被浏览器改写的情况都视为「该文件无法原生装载」
 * （回退页面注入通道——`new File(bytes, name)` 永远保留原名）：
 *   - `chrome.downloads` 对不合规名字直接报 "Invalid filename"：含
 *     `<>:"/\|?*`、控制符、以 `.` 开头、以 `.` 或空格结尾、Windows 保留设备名
 *     （CON/PRN/AUX/NUL/COM1-9/LPT1-9）、`.lnk` → 调用前自检，给精准原因；
 *   - Blob 的 MIME 必须是 `application/octet-stream`：其它类型会让 Chrome 按
 *     MIME 改写扩展名（空类型 → `.txt`；`application/x-tar` → `.tar.gz` 被削成
 *     `.tar`）；
 *   - 同名旧文件会被 `uniquify` 改成 `name (1).ext` → 落盘前清理本扩展留下的
 *     同名旧条目，落盘后仍逐字符核对 basename。
 *
 * ==================== 用户设置相关 ====================
 *
 * 浏览器开启「下载前询问每个文件的保存位置」时，`saveAs:false` 挡不住系统
 * 保存对话框：条目会停在 in_progress 且迟迟没有文件名（或被立即取消）。
 * 这种情况在 2 秒内快速失败并撤销下载，绝不把保存对话框晾在用户屏幕上。
 */

import { arrayBufferToBase64 } from '@/utils/shared/base64';
import { ensureOffscreenHost } from '@/utils/offscreen-host';
import { boundedText } from './text-runtime';
import {
  UPLOAD_STAGING_CHANNEL,
  UPLOAD_STAGING_OP,
  type UploadStagingReply,
} from './upload-staging-protocol';

/** 临时文件在浏览器下载目录下的暂存子目录（Chrome 会在下载目录下创建它）。 */
export const UPLOAD_STAGING_DIR = 'agentnexus-upload/';

/** Blob 暂存恒用 octet-stream（原因见文件头「文件名纪律」）。 */
export const STAGING_MIME = 'application/octet-stream';

/** data URL 回退的单文件上限：再大就只报「无法原生装载」，不做内存硬扛。 */
export const STAGING_DATA_URL_MAX_BYTES = 16 * 1024 * 1024;

/** 离屏宿主冷启动（创建 + 加载）的等待上限。 */
const OFFSCREEN_READY_TIMEOUT_MS = 15_000;
/** 单次暂存信道往返（含未就绪时的重发）的总上限。 */
const STAGE_REQUEST_TIMEOUT_MS = 10_000;
/** 单次发信后等待应答的时间：未就绪期间消息会丢，按此节奏重发。 */
const STAGE_ATTEMPT_TIMEOUT_MS = 400;
const STAGE_RETRY_INTERVAL_MS = 150;
/** 旧条目清理是尽力而为，不值得拖慢主流程。 */
const STALE_SWEEP_TIMEOUT_MS = 1_500;
const POLL_INTERVAL_MS = 100;
/** in_progress 且「既没有文件名、也没有任何字节落盘」持续超过该时长 → 判定卡在保存对话框。 */
const PROMPT_SUSPECT_MS = 2_000;
/** 释放 URL 的等待上限（宿主已在，正常是毫秒级）。 */
const RELEASE_TIMEOUT_MS = 2_000;

export type StagingFailureCode =
  /** 文件名无法原样落盘（浏览器会拒绝或改写） */
  | 'FILE_NAME_UNSTAGEABLE'
  /** 两条字节交付通路都不可用（离屏宿主不可用且超出 data URL 上限） */
  | 'STAGING_UNAVAILABLE'
  /** chrome.downloads 创建失败 / 条目丢失 / 写入中断 */
  | 'STAGING_FAILED'
  /** 浏览器大概率弹出了保存对话框（开启了逐文件询问） */
  | 'STAGING_PROMPT_LIKELY'
  /** 浏览器把该下载标记为不安全（危险/少见），文件不会正常落盘 */
  | 'STAGING_BLOCKED'
  /** 落盘文件名与工作区文件名不一致（被改写/截断/撞名） */
  | 'STAGED_NAME_MISMATCH'
  | 'TIMEOUT'
  | 'ABORTED';

export type StagingRoute = 'offscreen-blob' | 'data-url';

export interface StagedTempFile {
  downloadId: number;
  /** 磁盘绝对路径（供 CDP DOM.setFileInputFiles 使用） */
  path: string;
}

export type MaterializeResult =
  | { ok: true; temp: StagedTempFile; route: StagingRoute }
  | { ok: false; code: StagingFailureCode; reason: string };

interface StagingSource {
  url: string;
  route: StagingRoute;
  /** 下载结束（无论成败）后调用：释放 blob URL / 丢弃 data 字符串的引用 */
  release: () => Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const basename = (filePath: string): string => filePath.split(/[\\/]/).pop() || '';

/** Windows 保留设备名：不论是否带扩展名都不能作为文件名。 */
const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

/**
 * 文件名能否**原样**落盘（与 `chrome.downloads` 的校验口径一致，并补充实测
 * 会被改写/拒绝的情形）。返回 null 表示可用，否则返回不可用的原因。
 */
export function describeUnstageableFileName(name: string): string | null {
  if (!name) return '文件名为空';
  if (name === '.' || name === '..') return '文件名是路径别名（. 或 ..）';
  if (name.length > 255) return `文件名 ${name.length} 字符，超过文件系统单段 255 的上限`;
  const controlCode = Array.from(name).find((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  });
  if (controlCode !== undefined) return '文件名含控制字符';
  if (/[<>:"/\\|?*]/.test(name)) return '文件名含 Windows 不允许的字符（<>:"/\\|?*）';
  if (name.startsWith('.')) return '文件名以 . 开头（浏览器下载会拒绝）';
  if (/[ .]$/.test(name)) return '文件名以空格或 . 结尾（Windows 会静默剥掉）';
  if (RESERVED_WINDOWS_NAME.test(name)) return '文件名是 Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）';
  if (/\.lnk$/i.test(name)) return '文件名是 .lnk 快捷方式（浏览器下载会拒绝）';
  return null;
}

// ────────────────────────── offscreen blob URL 通路 ──────────────────────────

interface PendingStagingRequest {
  resolve: (reply: UploadStagingReply) => void;
  timer: ReturnType<typeof setTimeout>;
}

let stagingChannel: BroadcastChannel | undefined;
const pendingStaging = new Map<number, PendingStagingRequest>();
let nextStagingRequestId = 1;

/** 取（或惰性建）与离屏宿主之间的信道；环境不支持 BroadcastChannel 时返回 undefined。 */
function getStagingChannel(): BroadcastChannel | undefined {
  if (stagingChannel) return stagingChannel;
  if (typeof BroadcastChannel === 'undefined') return undefined;
  try {
    const channel = new BroadcastChannel(UPLOAD_STAGING_CHANNEL);
    channel.onmessage = (event: MessageEvent) => {
      const reply = event.data as UploadStagingReply | null;
      if (!reply || typeof reply !== 'object' || !Number.isSafeInteger(reply.id) || typeof reply.ok !== 'boolean') return;
      const entry = pendingStaging.get(reply.id);
      if (!entry) return;
      pendingStaging.delete(reply.id);
      clearTimeout(entry.timer);
      entry.resolve(reply);
    };
    stagingChannel = channel;
    return channel;
  } catch {
    return undefined;
  }
}

/** 没有待应答请求时关闭信道：不在 service worker 里留一个常驻的开放句柄。 */
function releaseStagingChannelIfIdle(): void {
  if (!stagingChannel || pendingStaging.size) return;
  try {
    stagingChannel.onmessage = null;
    stagingChannel.close();
  } catch {
    /* 信道已关闭 */
  }
  stagingChannel = undefined;
}

/** 发一条暂存请求并等待配对应答；超时或环境不支持时返回 undefined。 */
function requestStaging(
  payload: { op: typeof UPLOAD_STAGING_OP.CREATE; blob: Blob } | { op: typeof UPLOAD_STAGING_OP.RELEASE; url: string },
  timeoutMs: number,
): Promise<UploadStagingReply | undefined> {
  const channel = getStagingChannel();
  if (!channel) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const id = nextStagingRequestId++;
    const finish = (reply: UploadStagingReply | undefined): void => {
      pendingStaging.delete(id);
      releaseStagingChannelIfIdle();
      resolve(reply);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    pendingStaging.set(id, {
      resolve: (reply) => {
        clearTimeout(timer);
        finish(reply);
      },
      timer,
    });
    try {
      channel.postMessage({ id, ...payload });
    } catch {
      clearTimeout(timer);
      finish(undefined);
    }
  });
}

/** 经离屏宿主签发 blob URL。宿主未就绪期间消息会丢，按固定节奏重发直到有应答或到期。 */
async function acquireOffscreenBlobUrl(blob: Blob, signal?: AbortSignal): Promise<{ ok: true; url: string } | { ok: false; reason: string }> {
  try {
    await boundedText(ensureOffscreenHost(), '等待离屏宿主', OFFSCREEN_READY_TIMEOUT_MS);
  } catch (error) {
    signal?.throwIfAborted();
    return { ok: false, reason: `离屏宿主不可用（${errorText(error)}）` };
  }
  if (!getStagingChannel()) return { ok: false, reason: '当前环境不支持 BroadcastChannel' };
  const deadline = Date.now() + STAGE_REQUEST_TIMEOUT_MS;
  while (true) {
    signal?.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, reason: '离屏宿主在限定时间内未应答暂存请求' };
    const reply = await requestStaging(
      { op: UPLOAD_STAGING_OP.CREATE, blob },
      Math.min(STAGE_ATTEMPT_TIMEOUT_MS, remaining),
    );
    if (reply) {
      if (reply.ok && typeof reply.url === 'string' && reply.url.startsWith('blob:')) return { ok: true, url: reply.url };
      return { ok: false, reason: reply.ok ? '离屏宿主未返回 blob URL' : reply.error };
    }
    await sleep(STAGE_RETRY_INTERVAL_MS);
  }
}

/** 释放离屏宿主签发的 blob URL（尽力而为：宿主已不在时 URL 随文档一并回收）。 */
async function releaseOffscreenBlobUrl(url: string): Promise<void> {
  const deadline = Date.now() + RELEASE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const reply = await requestStaging(
      { op: UPLOAD_STAGING_OP.RELEASE, url },
      Math.min(STAGE_ATTEMPT_TIMEOUT_MS, Math.max(1, deadline - Date.now())),
    );
    if (reply) return;
    await sleep(STAGE_RETRY_INTERVAL_MS);
  }
}

// ────────────────────────── 字节交付通路选择 ──────────────────────────

async function acquireStagingSource(
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<{ ok: true; source: StagingSource } | { ok: false; code: StagingFailureCode; reason: string }> {
  let offscreenFailure = '';
  try {
    const blob = new Blob([bytes as unknown as BlobPart], { type: STAGING_MIME });
    const issued = await acquireOffscreenBlobUrl(blob, signal);
    if (issued.ok) {
      const url = issued.url;
      return {
        ok: true,
        source: { url, route: 'offscreen-blob', release: () => releaseOffscreenBlobUrl(url) },
      };
    }
    offscreenFailure = issued.reason;
  } catch (error) {
    signal?.throwIfAborted();
    offscreenFailure = errorText(error);
  }
  if (bytes.length > STAGING_DATA_URL_MAX_BYTES)
    return {
      ok: false,
      code: 'STAGING_UNAVAILABLE',
      reason: `${offscreenFailure}；且文件 ${(bytes.length / 1024 / 1024).toFixed(1)}MB 超过 data URL 回退上限 ${STAGING_DATA_URL_MAX_BYTES / 1024 / 1024}MB`,
    };
  const url = `data:${STAGING_MIME};base64,${arrayBufferToBase64(bytes)}`;
  return { ok: true, source: { url, route: 'data-url', release: () => Promise.resolve() } };
}

// ────────────────────────── 下载条目清理 ──────────────────────────

/** 本模块依赖的下载条目字段（chrome.downloads.DownloadItem 的子集）。 */
interface StagingDownloadItem {
  id: number;
  state?: string;
  /** 本地绝对路径；逐文件询问设置下在用户选定之前为空 */
  filename?: string;
  error?: string;
  danger?: string;
  exists?: boolean;
  bytesReceived?: number;
  byExtensionId?: string;
}

/** 本模块依赖的 chrome.downloads 能力面（与扩展全局解耦，便于单测替身）。 */
interface StagingDownloadsApi {
  download(options: { url: string; filename: string; saveAs: boolean; conflictAction: string }): Promise<number>;
  search(query: { id?: number; filenameRegex?: string; limit?: number }): Promise<StagingDownloadItem[]>;
  cancel(id: number): Promise<void>;
  removeFile(id: number): Promise<void>;
  erase(query: { id: number }): Promise<unknown>;
}

type BrowserGlobal = { chrome?: { runtime?: { id?: string }; downloads?: Partial<StagingDownloadsApi> } };

/** 取下载 API；能力不全（或环境里没有 chrome 全局）时返回 undefined。 */
function downloadsApi(): StagingDownloadsApi | undefined {
  const api = (globalThis as BrowserGlobal).chrome?.downloads;
  return typeof api?.download === 'function' && typeof api.search === 'function'
    ? (api as StagingDownloadsApi)
    : undefined;
}

async function destroyDownload(downloadId: number): Promise<void> {
  const downloads = downloadsApi();
  if (!downloads) return;
  try {
    await downloads.removeFile(downloadId);
  } catch {
    /* 文件可能尚未落盘 / 已不存在 */
  }
  try {
    await downloads.erase({ id: downloadId });
  } catch {
    /* 条目可能已被浏览器清理 */
  }
}

async function cancelDownload(downloadId: number): Promise<void> {
  try {
    await downloadsApi()?.cancel(downloadId);
  } catch {
    /* 已结束的下载无需取消 */
  }
}

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 清理本扩展此前留在暂存目录的同名旧条目（上次异常中断的残留）。
 * 只动「本扩展发起」的条目；用户手工放进该目录的文件一律不碰。
 */
async function clearStaleStagedCopies(fileName: string, signal?: AbortSignal): Promise<void> {
  const downloads = downloadsApi();
  const selfId = (globalThis as BrowserGlobal).chrome?.runtime?.id;
  if (!downloads?.search || !selfId) return;
  try {
    const items = await boundedText(
      downloads.search({
        filenameRegex: `${escapeRegex(UPLOAD_STAGING_DIR.slice(0, -1))}[\\\\/]${escapeRegex(fileName)}$`,
        limit: 8,
      }),
      '清理同名旧临时文件',
      STALE_SWEEP_TIMEOUT_MS,
    );
    for (const item of Array.isArray(items) ? items : []) {
      signal?.throwIfAborted();
      if (item?.byExtensionId !== selfId || !Number.isSafeInteger(item.id)) continue;
      await destroyDownload(item.id);
    }
  } catch {
    signal?.throwIfAborted();
    /* 清理失败不阻断：落盘后的 basename 核对会兜住撞名改写 */
  }
}

/** 清理一个暂存文件（磁盘文件 + 下载历史）。best-effort，永不抛错。 */
export async function cleanupTempFile(downloadId: number): Promise<void> {
  if (!Number.isSafeInteger(downloadId)) return;
  await destroyDownload(downloadId);
}

// ────────────────────────── 主流程 ──────────────────────────

interface SettleOutcome {
  settled: boolean;
  result?: MaterializeResult;
  /** in_progress 且「既没有文件名、也没有任何字节落盘」——疑似卡在保存对话框 */
  promptSuspect?: boolean;
}

/** 读取一次下载条目并判定是否终态；终态时已完成清理。 */
async function inspectDownload(downloadId: number, fileName: string): Promise<SettleOutcome> {
  const [item] = (await downloadsApi()?.search({ id: downloadId })) ?? [];
  if (!item) {
    return {
      settled: true,
      result: { ok: false, code: 'STAGING_FAILED', reason: '临时文件下载条目丢失（浏览器下载记录被清空）' },
    };
  }
  if (item.state === 'complete') {
    if (!item.filename) {
      await destroyDownload(downloadId);
      return {
        settled: true,
        result: { ok: false, code: 'STAGING_FAILED', reason: '临时文件完成但没有本地路径，原生通道不可用' },
      };
    }
    if (item.danger && item.danger !== 'safe') {
      await destroyDownload(downloadId);
      return {
        settled: true,
        result: {
          ok: false,
          code: 'STAGING_BLOCKED',
          reason: `浏览器把该临时文件标记为不安全下载（${item.danger}），未正常落盘`,
        },
      };
    }
    const stagedName = basename(item.filename);
    if (stagedName !== fileName) {
      await destroyDownload(downloadId);
      return {
        settled: true,
        result: {
          ok: false,
          code: 'STAGED_NAME_MISMATCH',
          reason: `落盘文件名被浏览器改写（${JSON.stringify(stagedName)} ≠ ${JSON.stringify(fileName)}），为避免网站收到改名文件而不使用该临时文件`,
        },
      };
    }
    return { settled: true, result: { ok: true, temp: { downloadId, path: item.filename }, route: 'data-url' } };
  }
  if (item.state === 'interrupted') {
    const detail = item.error ? `（${item.error}）` : '';
    await destroyDownload(downloadId);
    // 刚发起就被取消且从未拿到文件名：逐文件询问设置下浏览器直接取消下载。
    const promptLikely = !item.filename && (!item.error || item.error === 'USER_CANCELED');
    return {
      settled: true,
      result: {
        ok: false,
        code: promptLikely ? 'STAGING_PROMPT_LIKELY' : 'STAGING_FAILED',
        reason: promptLikely
          ? '浏览器取消了临时文件写入——大概率开启了「下载前询问每个文件的保存位置」。关闭该设置可启用原生装载；本次由注入通道接管。'
          : `临时文件写入中断${detail}——若浏览器开启了「下载前询问每个文件的保存位置」请关闭；本次由注入通道接管`,
      },
    };
  }
  return { settled: false, promptSuspect: !item.filename && !item.exists && !item.bytesReceived };
}

/**
 * 工作区字节 → 临时文件（下载目录的 agentnexus-upload/ 子目录）。
 * 返回**绝对路径**供 CDP 装载；调用方必须在收尾处 cleanupTempFile。
 * 任何前置条件不满足都返回结构化失败（不是抛错）——回退到注入通道是设计内的
 * 一等路径，失败原因要原样带给模型。
 */
export async function materializeTempFile(
  bytes: Uint8Array,
  fileName: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<MaterializeResult> {
  const unstageable = describeUnstageableFileName(fileName);
  if (unstageable) return { ok: false, code: 'FILE_NAME_UNSTAGEABLE', reason: unstageable };
  const downloads = downloadsApi();
  if (!downloads)
    return { ok: false, code: 'STAGING_UNAVAILABLE', reason: 'chrome.downloads API 不可用' };
  try {
    const acquired = await acquireStagingSource(bytes, signal);
    if (!acquired.ok) return acquired;
    const { source } = acquired;
    try {
      await clearStaleStagedCopies(fileName, signal);
      signal?.throwIfAborted();
      let downloadId: number;
      try {
        downloadId = await downloads.download({
          url: source.url,
          filename: UPLOAD_STAGING_DIR + fileName,
          saveAs: false,
          conflictAction: 'uniquify',
        });
      } catch (error) {
        return { ok: false, code: 'STAGING_FAILED', reason: `临时文件创建失败：${errorText(error)}` };
      }
      if (!Number.isSafeInteger(downloadId) || downloadId < 0) {
        return { ok: false, code: 'STAGING_FAILED', reason: 'chrome.downloads 未返回有效的下载条目 ID' };
      }
      let promptSuspectSince = 0;
      /** 终态已确认（含清理）。轮询途中任何异常退出都必须撤销并删除条目，不留半截文件。 */
      let settled = false;
      try {
        while (true) {
          signal?.throwIfAborted();
          const outcome = await inspectDownload(downloadId, fileName);
          if (outcome.settled) {
            settled = true;
            return outcome.result!.ok ? { ...outcome.result!, route: source.route } : outcome.result!;
          }
          if (Date.now() > deadline) {
            settled = true;
            await cancelDownload(downloadId);
            await destroyDownload(downloadId);
            return { ok: false, code: 'TIMEOUT', reason: '临时文件写入超时' };
          }
          if (outcome.promptSuspect) {
            if (!promptSuspectSince) promptSuspectSince = Date.now();
            else if (Date.now() - promptSuspectSince > PROMPT_SUSPECT_MS) {
              settled = true;
              await cancelDownload(downloadId);
              await destroyDownload(downloadId);
              return {
                ok: false,
                code: 'STAGING_PROMPT_LIKELY',
                reason:
                  '临时文件迟迟未开始写入——浏览器可能开启了「下载前询问每个文件的保存位置」。关闭该设置可启用原生装载；本次由注入通道接管。',
              };
            }
          } else {
            promptSuspectSince = 0;
          }
          await sleep(POLL_INTERVAL_MS);
        }
      } finally {
        if (!settled) {
          await cancelDownload(downloadId);
          await destroyDownload(downloadId);
        }
      }
    } finally {
      // 下载已终态（完成/中断/撤销）才走到这里；此时释放 blob URL 不会再打断写入。
      await source.release().catch(() => undefined);
    }
  } catch (error) {
    if (signal?.aborted) return { ok: false, code: 'ABORTED', reason: '上传已取消' };
    return { ok: false, code: 'STAGING_FAILED', reason: `临时文件落盘异常：${errorText(error)}` };
  }
}
