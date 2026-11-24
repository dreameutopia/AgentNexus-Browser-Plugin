/**
 * 网页上传临时文件的字节交付协议（零依赖唯一事实源）。
 *
 * 为什么需要它：原生上传通道要把工作区字节交给 CDP `DOM.setFileInputFiles`，
 * 而该命令只认**磁盘绝对路径**——字节必须先落成真实文件。MV3 里唯一能把任意
 * 字节写到已知路径的能力是 `chrome.downloads`，它接收 URL 而不是字节：
 *
 *   - service worker（工具运行处）**没有** `URL.createObjectURL`（实测
 *     `typeof === 'undefined'`），也没有 `Worker`；
 *   - 扩展消息（chrome.runtime.sendMessage）按 JSON 序列化，Blob 过不去；
 *   - `BroadcastChannel` 用结构化克隆，Blob 是句柄传递（零拷贝），且在
 *     service worker 与同源 offscreen 文档之间可用（实测可用）。
 *
 * 于是通道设计为：
 *
 *   background service worker ──(BroadcastChannel, 携带 Blob)──▶ offscreen 文档
 *      ◀──(同一信道，返回 blob: URL)──
 *
 * offscreen 文档有 DOM，由它 `URL.createObjectURL`；下载完成后 background
 * 再经同一信道请求 `release` 释放 URL。只定义消息形状，不负责创建文档——
 * 宿主是全扩展共享的那一个（`utils/offscreen-host.ts`）。
 *
 * Blob 的 MIME 恒为 `application/octet-stream`：Chrome 下载 blob URL 时会按
 * MIME **改写扩展名**（空类型 → `.txt`、`application/x-tar` 会把 `.tar.gz` 削成
 * `.tar`，实测），只有 octet-stream 原样保留调用方给出的文件名。网站看到的
 * 文件名来自落盘路径的最后一段，名字被改写就等于上传了另一个文件。
 */

/** background ↔ offscreen 的上传暂存信道名。 */
export const UPLOAD_STAGING_CHANNEL = 'agentnexus:upload-staging';

/** 暂存操作：`create` 把 Blob 变成 blob: URL；`release` 用完后释放。 */
export const UPLOAD_STAGING_OP = {
  CREATE: 'create',
  RELEASE: 'release',
} as const;

/** 暂存请求的统一信封：`id` 由请求方生成，应答原样带回用于配对。 */
export interface UploadStagingEnvelope {
  id: number;
  op: (typeof UPLOAD_STAGING_OP)[keyof typeof UPLOAD_STAGING_OP];
}

/** create 请求：携带待落盘的字节。 */
export interface UploadStagingCreateRequest extends UploadStagingEnvelope {
  op: typeof UPLOAD_STAGING_OP.CREATE;
  blob: Blob;
}

/** release 请求：下载结束（无论成败）后释放 URL。 */
export interface UploadStagingReleaseRequest extends UploadStagingEnvelope {
  op: typeof UPLOAD_STAGING_OP.RELEASE;
  url: string;
}

export type UploadStagingRequest = UploadStagingCreateRequest | UploadStagingReleaseRequest;

/** 应答：成功时 create 附带 blob: URL。 */
export type UploadStagingReply =
  | { id: number; ok: true; url?: string }
  | { id: number; ok: false; error: string };

/** 判断一条消息是否是本协议的 create 请求（宿主侧入参收窄用）。 */
export function isUploadStagingCreateRequest(value: unknown): value is UploadStagingCreateRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Partial<UploadStagingCreateRequest>;
  return (
    request.op === UPLOAD_STAGING_OP.CREATE &&
    Number.isSafeInteger(request.id) &&
    typeof request.blob === 'object' &&
    request.blob !== null &&
    typeof Blob !== 'undefined' &&
    request.blob instanceof Blob
  );
}

/** 判断一条消息是否是本协议的 release 请求（宿主侧入参收窄用）。 */
export function isUploadStagingReleaseRequest(value: unknown): value is UploadStagingReleaseRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Partial<UploadStagingReleaseRequest>;
  return (
    request.op === UPLOAD_STAGING_OP.RELEASE &&
    Number.isSafeInteger(request.id) &&
    typeof request.url === 'string' &&
    request.url.startsWith('blob:')
  );
}
