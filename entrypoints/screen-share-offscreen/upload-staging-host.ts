/**
 * 上传暂存的离屏执行体（协议见 tools/browser/upload-staging-protocol.ts）。
 *
 * 回答 browser_upload 原生通道的一个硬约束：把工作区字节交给
 * `DOM.setFileInputFiles` 之前必须先落成磁盘文件，而落盘只能走
 * `chrome.downloads.download({ url })`——service worker 里没有
 * `URL.createObjectURL`，拿不到可下载的 blob URL。本模块运行在扩展的
 * offscreen document（有 DOM）中，经 BroadcastChannel 收下 background 传来的
 * Blob（结构化克隆，句柄传递），把 blob URL 交回去。
 *
 * 防御点：
 * 1. **只释放自己签发的 URL**：release 请求必须命中本宿主签发表，不替任何
 *    上下文撤销陌生的 blob URL（那是别人正在用的资源）。
 * 2. **应答必达**：每个带合法 id 的请求都会得到一条应答——入参不合法、
 *    操作未知、执行抛错都回 `ok:false` + 可定位原因，绝不静默丢弃
 *    （请求方会一直等到超时，错误信息却丢失了）。
 * 3. **卸载即回收**：宿主被卸载时关闭信道并释放全部未释放的 URL。
 *
 * 与剪贴板、Python、Mermaid 共处同一个 offscreen 文档——Chrome 每 profile
 * 只允许一个 offscreen 文档，新能力必须复用它而不是另建。
 */

import {
  UPLOAD_STAGING_CHANNEL,
  isUploadStagingCreateRequest,
  isUploadStagingReleaseRequest,
  type UploadStagingReply,
} from '@/tools/browser/upload-staging-protocol';

/**
 * 把暂存宿主挂到一条 BroadcastChannel 上。
 * @returns 卸载函数（关闭信道并释放全部已签发 URL）
 */
export function attachUploadStagingHost(channel: BroadcastChannel): () => void {
  /** 本宿主签发、尚未释放的 blob URL。 */
  const issued = new Set<string>();
  channel.onmessage = (event: MessageEvent) => {
    const data: unknown = event.data;
    const id = (data as { id?: unknown } | null)?.id;
    if (!Number.isSafeInteger(id)) return;
    const reply = (payload: UploadStagingReply) => {
      try {
        channel.postMessage(payload);
      } catch (error) {
        console.warn('[UploadStagingHost] 应答失败:', error instanceof Error ? error.message : String(error));
      }
    };
    try {
      if (isUploadStagingCreateRequest(data)) {
        const url = URL.createObjectURL(data.blob);
        issued.add(url);
        reply({ id: data.id, ok: true, url });
        return;
      }
      if (isUploadStagingReleaseRequest(data)) {
        if (!issued.has(data.url)) {
          reply({ id: data.id, ok: false, error: 'UNKNOWN_STAGING_URL：该 blob URL 不是本宿主签发或已被释放。' });
          return;
        }
        URL.revokeObjectURL(data.url);
        issued.delete(data.url);
        reply({ id: data.id, ok: true });
        return;
      }
      reply({ id: id as number, ok: false, error: 'INVALID_REQUEST：不是上传暂存协议的请求。' });
    } catch (error) {
      reply({
        id: id as number,
        ok: false,
        error: `STAGING_HOST_FAILED：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };
  return () => {
    channel.onmessage = null;
    for (const url of issued) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* 文档卸载时浏览器会一并回收；此处失败无需补救 */
      }
    }
    issued.clear();
    try {
      channel.close();
    } catch {
      /* 信道已关闭 */
    }
  };
}

let uninstall: (() => void) | undefined;

/** 安装上传暂存宿主（幂等）：offscreen 文档入口调用。 */
export function installUploadStagingHost(): () => void {
  if (!uninstall) uninstall = attachUploadStagingHost(new BroadcastChannel(UPLOAD_STAGING_CHANNEL));
  return uninstall;
}
