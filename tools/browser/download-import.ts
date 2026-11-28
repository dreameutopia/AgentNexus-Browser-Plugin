import type { WorkspaceArtifact } from '@/utils/python-workspace/artifact-contract';
import { ArtifactSizeLimitError, readArtifactResponse } from '@/utils/python-workspace/artifact-fetch';
import { truncateWorkspaceName, WorkspaceMissingChatError } from '@/utils/python-workspace/paths';
import { saveWorkspaceOutput } from '@/utils/python-workspace/store';
import { withNamedLock } from '@/utils/shared/async-lock';
import { withDeadline } from '../common/frame-read';
import { resolveDownloadStage, type DownloadStage } from './download-stage';

export const DOWNLOAD_IMPORT_LIMIT = 100_000_000;
const PREFIX = 'browser-download-task:';
const PENDING_KEY = PREFIX + 'pending';
const ALARM = 'agentnexus-download-import';
const activeImports = new Map<string, Promise<void>>();
let reconciling = false;

type WorkspaceResult =
  | { workspaceStatus: 'waiting' | 'too_large' | 'permission_required' }
  | { workspaceStatus: 'unavailable'; workspaceCode?: 'DOWNLOAD_RECORD_MISSING' | 'LOCAL_FILE_MISSING' | 'LOCAL_PATH_MISSING' }
  | {
    workspaceStatus: 'failed';
    workspaceCode: 'UNSUPPORTED_LOCAL_PATH' | 'LOCAL_READ_TIMED_OUT' | 'LOCAL_READ_FAILED' |
      'LOCAL_SIZE_CHANGED' | 'WORKSPACE_CHAT_MISSING' | 'WORKSPACE_QUOTA_EXCEEDED' |
      'WORKSPACE_WRITE_TIMED_OUT' | 'WORKSPACE_WRITE_FAILED';
    workspaceError: string;
  }
  | { workspaceStatus: 'imported'; file: WorkspaceArtifact };

export type DownloadImportResult = WorkspaceResult & {
  downloadId: string;
  browserDownloadId: number;
  downloadState: chrome.downloads.DownloadItem['state'] | 'missing';
  filename?: string;
  sizeBytes?: number;
  downloadError?: string;
  danger?: chrome.downloads.DownloadItem['danger'];
  paused?: boolean;
  bytesReceived?: number;
  totalBytes?: number;
  progressPercent?: number;
  canResume?: boolean;
  /** 插件侧观察到的下载阶段（单一事实源：download-stage.ts） */
  stage: DownloadStage;
  /** 零字节停滞时长（毫秒）；非停滞时为 0 */
  stalledMs: number;
  /** 目标路径尚未确定的持续时长（毫秒）；路径已确定时为 0 */
  targetPathPendingMs: number;
  /** 浏览器是否已确定目标保存路径（false = 尚未确定） */
  targetPathResolved: boolean;
  /**
   * 是否应当让模型去问用户一次（同一任务只提示一次）。
   * 由插件侧持久化标记保证「同一问题不重复问」。
   */
  askUserAction: boolean;
};

interface DownloadImportJob {
  id: string;
  chatId: string;
  browserDownloadId: number;
  startTime: string;
  incognito: boolean;
  revision: number;
  result?: DownloadImportResult;
  /**
   * 插件侧首次观察到该下载条目的时刻（epoch ms）。
   *
   * 停滞时长以**它**为基准而不是浏览器的 startTime：浏览器的 startTime 是
   * 网络请求发出的时刻，若源站迟迟不回响应头，它会远早于下载条目真正出现
   * （也就远早于「另存为」窗口弹出）。用观察时刻做基准，判定只会**偏晚**
   * 不会偏早——宁可晚报也不误报。
   */
  observedAt?: number;
  /**
   * 是否已经就「等待用户选择保存位置」向用户求助过。
   * 持久化这一位，保证**同一个下载任务只求助一次**——模型问过之后继续查
   * status 即可，不会被反复弹窗打扰。
   */
  userPrompted?: boolean;
}

function filenameOf(path: string): string {
  return path.split(/[/\\]/).at(-1) ?? '';
}

/** Only accept absolute local paths from Chrome's completed DownloadItem. */
function downloadFileUrl(path: string): string | undefined {
  const drive = /^[A-Za-z]:[/\\]/.test(path);
  const parts = (drive ? path.replace(/\\/g, '/').slice(3) : path.slice(1)).split('/');
  if ((!drive && !path.startsWith('/')) || parts.some(part => !part || part === '.' || part === '..' || part.includes('\0'))) {
    return;
  }
  return 'file:///' + (drive ? path.slice(0, 2) + '/' : '') + parts.map(encodeURIComponent).join('/');
}

async function loadJob(id: string): Promise<DownloadImportJob | undefined> {
  const key = PREFIX + id;
  return (await chrome.storage.local.get(key))[key];
}

async function syncAlarm(pending: readonly string[]): Promise<void> {
  try {
    if (!chrome.alarms) return;
    if (!pending.length) await chrome.alarms.clear(ALARM);
    else if (!await chrome.alarms.get(ALARM)) {
      await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
    }
  } catch (error) {
    console.warn('[DownloadImport] 无法调度已登记下载，将在启动或查询时重试', error);
  }
}

export async function trackDownloadImport(item: chrome.downloads.DownloadItem, chatId: string): Promise<DownloadImportResult> {
  const job = await withNamedLock(ALARM, async () => {
    const bindingKey = PREFIX + 'native:' + item.id;
    const data = await chrome.storage.local.get([bindingKey, PENDING_KEY]);
    const previous = typeof data[bindingKey] === 'string' ? await loadJob(data[bindingKey]) : undefined;
    if (previous && previous.startTime === item.startTime && previous.incognito === item.incognito) {
      if (previous.chatId !== chatId) throw new Error('下载记录已归属于另一个会话');
      return previous;
    }
    const job: DownloadImportJob = {
      id: crypto.randomUUID(), chatId, browserDownloadId: item.id, startTime: item.startTime, incognito: item.incognito, revision: 0,
      observedAt: Date.now(),
    };
    const pending = [...(data[PENDING_KEY] ?? []), job.id];
    await syncAlarm(pending);
    await chrome.storage.local.set({ [PREFIX + job.id]: job, [bindingKey]: job.id, [PENDING_KEY]: pending });
    return job;
  });
  if (!job.result) queueReconcile(job.id);
  return job.result ?? snapshot(job, item);
}

async function importOriginal(
  item: chrome.downloads.DownloadItem,
  job: DownloadImportJob,
): Promise<WorkspaceResult> {
  if (item.state !== 'complete') {
    return { workspaceStatus: item.state === 'in_progress' ? 'waiting' : 'unavailable' };
  }
  if (!item.exists) return { workspaceStatus: 'unavailable', workspaceCode: 'LOCAL_FILE_MISSING' };
  if (!item.filename) return { workspaceStatus: 'unavailable', workspaceCode: 'LOCAL_PATH_MISSING' };
  if (item.fileSize >= DOWNLOAD_IMPORT_LIMIT) return { workspaceStatus: 'too_large' };
  const url = downloadFileUrl(item.filename);
  if (!url) return { workspaceStatus: 'failed', workspaceCode: 'UNSUPPORTED_LOCAL_PATH', workspaceError: '保存位置不是支持的本地绝对路径。' };
  if (!await chrome.extension.isAllowedFileSchemeAccess()) return { workspaceStatus: 'permission_required' };

  const readSignal = AbortSignal.timeout(25_000);
  let blob: Blob;
  try {
    const response = await fetch(url, { signal: readSignal });
    blob = await readArtifactResponse(response, DOWNLOAD_IMPORT_LIMIT - 1, readSignal);
  } catch (error) {
    if (error instanceof ArtifactSizeLimitError) return { workspaceStatus: 'too_large' };
    if (readSignal.aborted) {
      return { workspaceStatus: 'failed', workspaceCode: 'LOCAL_READ_TIMED_OUT', workspaceError: '读取本机文件超时，可用同一 ID 续查。' };
    }
    return { workspaceStatus: 'failed', workspaceCode: 'LOCAL_READ_FAILED', workspaceError: '本机文件读取失败，请检查文件是否仍可访问。' };
  }

  if (item.fileSize >= 0 && blob.size !== item.fileSize) {
    return { workspaceStatus: 'failed', workspaceCode: 'LOCAL_SIZE_CHANGED', workspaceError: '本机文件大小与浏览器记录不符，请核对原件。' };
  }
  const name = truncateWorkspaceName(filenameOf(item.filename), '');
  const writeSignal = AbortSignal.timeout(25_000);
  try {
    const file = await saveWorkspaceOutput(job.chatId, 'outputs/' + name, blob, writeSignal, job.id);
    return { workspaceStatus: 'imported', file };
  } catch (error) {
    if (error instanceof WorkspaceMissingChatError) {
      return { workspaceStatus: 'failed', workspaceCode: 'WORKSPACE_CHAT_MISSING', workspaceError: '原会话已不存在。' };
    }
    if (error instanceof Error && (error.name === 'QuotaExceededError' ||
      /^Workspace (?:file limit|total limit|limit is)/.test(error.message))) {
      return { workspaceStatus: 'failed', workspaceCode: 'WORKSPACE_QUOTA_EXCEEDED', workspaceError: '工作区或浏览器存储配额不足。' };
    }
    if (writeSignal.aborted) {
      return { workspaceStatus: 'failed', workspaceCode: 'WORKSPACE_WRITE_TIMED_OUT', workspaceError: '工作区写入超时，可用同一 ID 续查。' };
    }
    return { workspaceStatus: 'failed', workspaceCode: 'WORKSPACE_WRITE_FAILED', workspaceError: '工作区写入失败，可用同一 ID 续查。' };
  }
}

function snapshot(job: DownloadImportJob, item?: chrome.downloads.DownloadItem, workspace?: WorkspaceResult): DownloadImportResult {
  const ids = { downloadId: job.id, browserDownloadId: job.browserDownloadId };
  if (!item) {
    return {
      ...ids,
      downloadState: 'missing',
      workspaceStatus: 'unavailable',
      workspaceCode: 'DOWNLOAD_RECORD_MISSING',
      stage: 'unknown',
      stalledMs: 0,
      targetPathPendingMs: 0,
      targetPathResolved: false,
      askUserAction: false,
    };
  }
  const bytesReceived = item.bytesReceived >= 0 ? item.bytesReceived : undefined;
  const totalBytes = item.totalBytes >= 0 ? item.totalBytes : undefined;
  const progressPercent = item.state === 'complete' ? 100 : bytesReceived !== undefined && totalBytes
    ? Math.min(100, Math.floor(100 * bytesReceived / totalBytes)) : undefined;
  // 目标路径是否已确定：扩展 API 的 filename 由 Chromium 的 GetTargetFilePath()
  // 映射而来，路径未定时为空串（见 download-stage.ts 头注）。
  const targetPathResolved = Boolean(item.filename);
  // 持续时长以**插件首次观察到本条目的时刻**（observedAt）为基准，而不是浏览器
  // 给的 startTime：startTime 是网络请求发出的时刻，源站迟迟不回响应头时它会
  // 远早于下载条目真正出现（也就远早于「另存为」窗口弹出）。以观察时刻为
  // 基准，判定只会偏晚不会偏早——宁可晚报也不误报。
  const observedAt = job.observedAt ?? Date.now();
  const elapsed = Math.max(0, Date.now() - observedAt);
  // 路径未定持续了多久（"等用户选保存位置"的主证据）。
  const targetPathPendingMs = targetPathResolved ? 0 : elapsed;
  // 零字节停滞时长：只有「仍在传、且一个字节都没收到」时才算；一旦收到过字节
  // （哪怕后来又停了），stalledMs 归零，避免把正常慢速下载误判成停滞。
  const stalledMs = item.state === 'in_progress' && item.bytesReceived === 0 ? elapsed : 0;
  const workspaceStatus = workspace?.workspaceStatus ?? (item.state === 'interrupted' ? 'unavailable' : 'waiting');
  const stage = resolveDownloadStage({
    downloadState: item.state,
    workspaceStatus,
    paused: item.paused,
    targetPathResolved,
    targetPathPendingMs,
    stalledMs,
  });
  return {
    ...ids,
    downloadState: item.state,
    filename: filenameOf(item.filename) || undefined,
    sizeBytes: item.fileSize >= 0 ? item.fileSize : undefined,
    downloadError: item.error,
    danger: item.danger,
    paused: item.paused,
    canResume: item.canResume,
    bytesReceived,
    totalBytes,
    progressPercent,
    stage,
    stalledMs,
    targetPathPendingMs,
    targetPathResolved,
    // askUserAction 的权威判定在 settleAskFlag（读存储里的最新标记）；
    // 这里先按内存快照给出初值，供未经 settle 的路径使用。
    askUserAction: stage === 'awaiting_user_save_location' && !job.userPrompted,
    ...(workspace ?? { workspaceStatus: item.state === 'interrupted' ? 'unavailable' : 'waiting' }),
  };
}

async function getNativeItem(job: DownloadImportJob): Promise<chrome.downloads.DownloadItem | undefined> {
  const [item] = await withDeadline(() => chrome.downloads.search({ id: job.browserDownloadId }), 3000, '查询已登记的浏览器下载');
  if (item?.startTime === job.startTime && item.incognito === job.incognito) return item;
}

/**
 * 认领「就「等待用户选择保存位置」向用户求助」的机会。
 *
 * 返回 true = 本次调用抢到了求助权（此前没人问过）；false = 已经问过了。
 * 写在 ALARM 锁内并只改一个字段，不动 revision——避免与 setResult 的乐观
 * 并发检查互相作废（setResult 读到的 revision 必须仍然匹配）。
 *
 * 这是**同一个下载任务只求助一次**的唯一保证：工具第一次把求助载荷
 * （userPrompt / askAction）交给模型时认领，之后同样的状态只会带上
 * 「已问过，别再问」的说明，不再诱导模型重复弹窗。
 */
async function claimUserPrompt(jobId: string): Promise<boolean> {
  return withNamedLock(ALARM, async () => {
    const key = PREFIX + jobId;
    const data = await chrome.storage.local.get(key);
    const current = data[key] as DownloadImportJob | undefined;
    if (!current || current.userPrompted) return false;
    await chrome.storage.local.set({ [key]: { ...current, userPrompted: true } });
    return true;
  });
}

/**
 * 把「是否该向用户求助」这一位收敛成**只发一次**。
 *
 * 观察方（模型）可能反复查同一个任务的状态；若每次都重新附上求助载荷，
 * 模型就会反复弹窗。认领动作放在插件侧持久化（见 claimUserPrompt），
 * 保证「同一任务只求助一次」，而阶段本身（stage）始终如实上报。
 *
 * 注意：认领读的是**存储里的最新值**而不是内存里的 job 快照——同一任务
 * 可能被并发查询（后台对账 + 模型查询），只有存储里的标记才是唯一事实源。
 */
async function settleAskFlag(job: DownloadImportJob, result: DownloadImportResult): Promise<DownloadImportResult> {
  if (result.stage !== 'awaiting_user_save_location') return result;
  const claimed = await claimUserPrompt(job.id);
  return claimed ? result : { ...result, askUserAction: false };
}

async function setResult(job: DownloadImportJob, result?: DownloadImportResult): Promise<void> {
  await withNamedLock(ALARM, async () => {
    const key = PREFIX + job.id;
    const data = await chrome.storage.local.get([PENDING_KEY, key]);
    const current = data[key] as DownloadImportJob | undefined;
    if (!current || current.revision !== job.revision) return;
    const pending = new Set<string>(data[PENDING_KEY] ?? []);
    if (result) pending.delete(job.id);
    else pending.add(job.id);
    const ids = [...pending];
    if (ids.length) await syncAlarm(ids);
    await chrome.storage.local.set({ [key]: { ...current, revision: current.revision + 1, result }, [PENDING_KEY]: ids });
    if (!ids.length) await syncAlarm(ids);
  });
}

function reportTrackingError(error: unknown): void {
  console.warn('[DownloadImport] 已登记任务处理失败', error);
}

function queueReconcile(id: string): Promise<void> {
  const current = activeImports.get(id);
  if (current) return current;
  const pending = (async () => {
    const job = await loadJob(id);
    if (!job || job.result) return;
    const item = await getNativeItem(job);
    if (item?.state === 'in_progress') return;
    const workspace = item?.state === 'complete'
      ? await withNamedLock(ALARM + ':file', () => importOriginal(item, job)) : undefined;
    await setResult(job, snapshot(job, item, workspace));
  })().catch(reportTrackingError).finally(() => activeImports.delete(id));
  activeImports.set(id, pending);
  return pending;
}

export function canRetryDownloadImport(result: DownloadImportResult): boolean {
  return result.workspaceStatus === 'failed' && (
    result.workspaceCode === 'LOCAL_READ_FAILED' ||
    result.workspaceCode === 'LOCAL_READ_TIMED_OUT' ||
    result.workspaceCode === 'WORKSPACE_WRITE_FAILED' ||
    result.workspaceCode === 'WORKSPACE_WRITE_TIMED_OUT' ||
    result.workspaceCode === 'WORKSPACE_QUOTA_EXCEEDED'
  );
}

export async function downloadImportStatus(id: string, chatId: string, retryImport = false): Promise<DownloadImportResult | undefined> {
  const job = await loadJob(id);
  if (!job || job.chatId !== chatId) return;
  const previous = job.result;
  const retryFailedImport = previous && retryImport && canRetryDownloadImport(previous);
  if (previous && !retryFailedImport && previous.workspaceStatus !== 'permission_required' &&
      !(previous.downloadState === 'interrupted' && previous.canResume)) return previous;
  const item = await getNativeItem(job);
  if (previous?.workspaceStatus === 'permission_required') {
    if (item?.state !== 'complete' || !await chrome.extension.isAllowedFileSchemeAccess()) return previous;
    await setResult(job);
  } else if (retryFailedImport) {
    if (!item) return snapshot(job);
    if (item.state !== 'complete') return previous;
    await setResult(job);
  } else if (previous) {
    if (!item || item.state === 'interrupted') return previous;
    await setResult(job);
  }
  if (item?.state !== 'in_progress') void queueReconcile(id);
  return settleAskFlag(job, snapshot(job, item));
}

async function refreshTrackingAlarm(): Promise<void> {
  await withNamedLock(ALARM, async () => {
    const data = await chrome.storage.local.get(PENDING_KEY);
    await syncAlarm(data[PENDING_KEY] ?? []);
  });
}

async function reconcilePending(): Promise<void> {
  if (reconciling) return;
  reconciling = true;
  try {
    await refreshTrackingAlarm();
    const data = await chrome.storage.local.get(PENDING_KEY);
    const pending: string[] = data[PENDING_KEY] ?? [];
    for (let i = 0; i < pending.length; i += 3) {
      await Promise.all(pending.slice(i, i + 3).map(queueReconcile));
    }
  } finally {
    reconciling = false;
  }
}

/** Wake only for our timer. Every reconciliation addresses a persisted browser download ID. */
export function initDownloadImport(): void {
  if (!chrome.alarms?.onAlarm || !chrome.storage?.local) return;
  const resume = () => { void reconcilePending().catch(reportTrackingError); };
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === ALARM) resume();
  });
  chrome.runtime.onStartup.addListener(resume);
  resume();
}
