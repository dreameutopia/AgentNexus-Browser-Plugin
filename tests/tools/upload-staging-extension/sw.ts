/**
 * 真实扩展探针用的 service worker 入口（不是产品代码）。
 *
 * upload-staging-browser-probe.mjs 把本文件连同**真实的**暂存模块一起打包进一个
 * 临时加载的 MV3 扩展，再经 CDP 在 service worker 里直接调用：这样
 * 「service worker 没有 URL.createObjectURL → 经 BroadcastChannel 把 Blob 交给
 * offscreen 文档 → blob URL → 真实 chrome.downloads 落盘」这条生产通路是在
 * 真实浏览器、真实扩展权限、真实下载子系统上被验证的。
 */
import { cleanupTempFile, materializeTempFile } from '../../../tools/browser/upload-staging';

const scope = globalThis as unknown as Record<string, unknown>;

/** 暂存一个文件：name 原样作为落盘文件名；content 是 UTF-8 文本（空串 = 只看大小）。 */
scope.__anxProbeStage = async (name: string, size: number, content: string, waitMs: number): Promise<unknown> => {
  const bytes = content ? new TextEncoder().encode(content) : new Uint8Array(size);
  return materializeTempFile(bytes, name, Date.now() + waitMs);
};
scope.__anxProbeCleanup = async (downloadId: number): Promise<void> => cleanupTempFile(downloadId);
type ProbeDownloadItem = { id: number; state?: string; filename?: string; byExtensionId?: string; danger?: string };
scope.__anxProbeHistory = async (): Promise<unknown> =>
  (await chrome.downloads.search({})).map((item: ProbeDownloadItem) => ({
    id: item.id,
    state: item.state,
    filename: item.filename,
    byExtensionId: item.byExtensionId,
    danger: item.danger,
  }));
/** 运行环境能力快照：证明确实跑在真实的 MV3 service worker 里。 */
scope.__anxProbeCapabilities = (): Record<string, unknown> => ({
  createObjectURL: typeof URL.createObjectURL,
  worker: typeof Worker,
  broadcastChannel: typeof BroadcastChannel,
  offscreen: typeof chrome.offscreen,
  extensionId: chrome.runtime.id,
});
