/**
 * CLI 执行租约（additive）。
 *
 * 语义：
 * - 一个浏览器同一时间只允许一个执行者；CLI 必须携带 4 位执行 ID；
 * - 侧边栏存在运行中的会话任务时拒绝申请；
 * - 已被其他执行 ID 持有时拒绝；
 * - 最后一次工具调用/工作区采集后 15 分钟无活动，凭证自动过期；
 * - 租约同时持久化到 chrome.storage.session，供侧边栏遮罩与 worker 重启恢复。
 *
 * 不触碰原有 WS/桌面端路径：只有收到 HOST_LEASE_* 消息才会进入本模块。
 */

import { listBusySessionIds } from '../conversation-runtime';
import { WebSocketClient } from '../ws/websocket-client';
import {
  EXECUTION_ID_ALPHABET,
  HOST_CAPABILITIES,
  HOST_LEASE_STORAGE_KEY,
  LEASE_TTL_MS,
  MessageType,
  type LeaseAcquirePayload,
  type LeaseDeniedPayload,
  type LeaseInfoPayload,
  type WebSocketMessage,
} from '../ws/websocket-types';
import type { HostSessionManager } from './host-session-manager';

type DenyCode = LeaseDeniedPayload['code'];

export class LeaseDeniedError extends Error {
  constructor(
    readonly code: DenyCode,
    message: string,
    readonly holder?: LeaseInfoPayload,
  ) {
    super(message);
    this.name = 'LeaseDeniedError';
  }
}

function generateExecutionId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return [...bytes]
    .map(byte => EXECUTION_ID_ALPHABET[byte % EXECUTION_ID_ALPHABET.length])
    .join('');
}

function isExecutionId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length === 4
    && [...value].every(char => EXECUTION_ID_ALPHABET.includes(char));
}

function normalizeWorkspaceRoot(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) {
    throw new LeaseDeniedError('INVALID_WORKSPACE', '必须绑定一个本地工作区目录');
  }
  return value.trim();
}

export class LeaseManager {
  private lease: LeaseInfoPayload | null = null;
  private expiryTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly sessionManager: HostSessionManager,
    private readonly client: WebSocketClient,
  ) {}

  /** worker 启动时恢复未过期的租约（不刷新 TTL） */
  async restore(): Promise<void> {
    if (!chrome.storage?.session) return;
    try {
      const stored = await chrome.storage.session.get(HOST_LEASE_STORAGE_KEY);
      const lease = stored?.[HOST_LEASE_STORAGE_KEY] as LeaseInfoPayload | undefined;
      if (!lease || !isExecutionId(lease.executionId)) return;
      if (lease.expiresAt <= Date.now()) {
        await this.clearStorage();
        return;
      }
      // 重建宿主会话映射（会话记录/工作区仍在 IndexedDB）
      await this.sessionManager.ensureSession({ sessionId: lease.sessionId, title: lease.title });
      this.lease = lease;
      this.scheduleExpiry();
      this.publish();
    } catch (error) {
      console.warn('[HostLease] 恢复执行租约失败', error);
    }
  }

  snapshot(): LeaseInfoPayload | null {
    this.prune();
    return this.lease;
  }

  async handleMessage(message: WebSocketMessage): Promise<void> {
    const correlationId = message.correlationId;
    try {
      switch (message.type) {
        case MessageType.HOST_LEASE_ACQUIRE:
          await this.acquire(message.payload as LeaseAcquirePayload, correlationId);
          return;
        case MessageType.HOST_LEASE_RELEASE:
          await this.release((message.payload as { executionId?: string } | undefined)?.executionId, correlationId);
          return;
        case MessageType.HOST_LEASE_STATUS:
          this.reply(MessageType.HOST_LEASE_STATUS_RESULT, correlationId, { lease: this.snapshot() });
          return;
        case MessageType.HOST_LEASE_TOUCH:
          this.touch((message.payload as { executionId?: string } | undefined)?.executionId);
          return;
        default:
          return;
      }
    } catch (error) {
      if (error instanceof LeaseDeniedError) {
        this.deny(correlationId, error.code, error.message, error.holder);
      } else {
        this.deny(correlationId, 'UNSUPPORTED', error instanceof Error ? error.message : String(error));
      }
    }
  }

  /** 工具调用/工作区采集活动：续期 15 分钟 */
  touch(executionId?: string): void {
    if (!this.lease) return;
    this.prune();
    if (!this.lease) return;
    if (executionId && this.lease.executionId !== executionId) return;
    const now = Date.now();
    this.lease.lastActivityAt = now;
    this.lease.expiresAt = now + LEASE_TTL_MS;
    this.scheduleExpiry();
    this.persist();
    this.publish();
  }

  touchBySession(sessionId: string): void {
    if (this.lease?.sessionId === sessionId) this.touch(this.lease.executionId);
  }

  touchByChatId(chatId: string): void {
    if (this.lease?.chatId === chatId) this.touch(this.lease.executionId);
  }

  /** 工具调用前校验执行凭证是否仍有效 */
  isChatLeased(chatId: string): boolean {
    this.prune();
    return this.lease?.chatId === chatId;
  }

  /** 侧边栏「解除执行权限」：允许强制释放 */
  async forceRelease(): Promise<void> {
    await this.clearLease();
    this.reply(MessageType.HOST_LEASE_RELEASED, undefined, {});
  }

  private async acquire(payload: LeaseAcquirePayload, correlationId?: string): Promise<void> {
    const workspaceRoot = normalizeWorkspaceRoot(payload?.workspaceRoot);
    this.prune();

    if (this.lease && this.lease.executionId !== payload.executionId) {
      throw new LeaseDeniedError(
        'LEASE_HELD',
        `浏览器已被执行 ${this.lease.executionId} 占用（工作区 ${this.lease.workspaceRoot}），请等待其结束或过期`,
        this.lease,
      );
    }

    if (!this.lease) {
      const busy = listBusySessionIds();
      if (busy.length > 0) {
        throw new LeaseDeniedError('SIDEPANEL_BUSY', '插件侧边栏有会话任务正在运行，暂不能申请执行权限');
      }

      const now = Date.now();
      const executionId = isExecutionId(payload.executionId) ? payload.executionId : generateExecutionId();
      const title = payload.title?.trim() || `CLI 执行 ${executionId}`;
      const session = await this.sessionManager.ensureSession({
        sessionId: executionId,
        title,
      });
      this.lease = {
        executionId,
        sessionId: session.sessionId,
        chatId: session.chatId,
        title,
        workspaceRoot,
        acquiredAt: now,
        lastActivityAt: now,
        expiresAt: now + LEASE_TTL_MS,
        ttlMs: LEASE_TTL_MS,
      };
      this.scheduleExpiry();
      await this.persist();
      this.publish();
    } else {
      // 同一执行 ID 重连续接：不刷新 TTL（空闲仍会按时过期）
      await this.sessionManager.ensureSession({
        sessionId: this.lease.sessionId,
        title: this.lease.title,
      });
      this.lease.workspaceRoot = workspaceRoot;
      await this.persist();
    }

    this.reply(MessageType.HOST_LEASE_ACQUIRED, correlationId, {
      ...this.lease,
      capabilities: [...HOST_CAPABILITIES],
    });
  }

  private async release(executionId: string | undefined, correlationId?: string): Promise<void> {
    this.prune();
    if (this.lease && executionId && this.lease.executionId !== executionId) {
      throw new LeaseDeniedError(
        'LEASE_HELD',
        `执行凭证不匹配：当前持有者 ${this.lease.executionId}`,
        this.lease,
      );
    }
    await this.clearLease();
    this.reply(MessageType.HOST_LEASE_RELEASED, correlationId, { executionId: executionId ?? '' });
  }

  private async clearLease(): Promise<void> {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    }
    this.lease = null;
    await this.clearStorage();
    this.publish();
  }

  private prune(): void {
    if (this.lease && this.lease.expiresAt <= Date.now()) {
      this.lease = null;
      if (this.expiryTimer) {
        clearTimeout(this.expiryTimer);
        this.expiryTimer = undefined;
      }
      void this.clearStorage();
      this.publish();
    }
  }

  private scheduleExpiry(): void {
    if (!this.lease) return;
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    const delay = Math.max(0, this.lease.expiresAt - Date.now());
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;
      this.prune();
    }, delay);
  }

  private persist(): Promise<void> {
    if (!this.lease || !chrome.storage?.session) return Promise.resolve();
    return chrome.storage.session.set({ [HOST_LEASE_STORAGE_KEY]: this.lease }).catch(() => undefined);
  }

  private clearStorage(): Promise<void> {
    if (!chrome.storage?.session) return Promise.resolve();
    return chrome.storage.session.remove(HOST_LEASE_STORAGE_KEY).catch(() => undefined);
  }

  /** 通知侧边栏即时刷新（轮询兜底） */
  private publish(): void {
    try {
      chrome.runtime.sendMessage({
        type: 'HOST_LEASE_CHANGED',
        lease: this.lease,
      }).catch(() => undefined);
    } catch {
      // 侧边栏未打开
    }
  }

  private reply(type: string, correlationId: string | undefined, payload: unknown): void {
    this.client.send({
      type,
      ...(correlationId ? { correlationId } : {}),
      payload,
    });
  }

  private deny(correlationId: string | undefined, code: DenyCode, message: string, holder?: LeaseInfoPayload): void {
    this.client.send({
      type: MessageType.HOST_LEASE_DENIED,
      ...(correlationId ? { correlationId } : {}),
      payload: { code, message, ...(holder ? { holder } : {}) },
    });
  }
}
