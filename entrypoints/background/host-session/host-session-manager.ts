/**
 * 宿主会话管理器（CLI 可选能力，additive）
 *
 * 背景：CLI 通过本地 WebSocket 直连插件，但工具层的工作区工具需要 chatId
 * 才能把产物写进会话工作区（否则抛 WORKSPACE_CONTEXT_REQUIRED）。
 * 本管理器为 CLI 创建一个隐藏的会话记录 + 标准工作区目录，并把 chatId
 * 注入工具执行上下文；桌面端/后端路径完全不经过这里。
 *
 * 设计约束：
 * - 只在收到 HOST_* 消息时创建会话，正常插件使用不产生副作用；
 * - 会话记录与工作区复用既有 chatDatabase（同一 IndexedDB 事务语义）；
 * - 二进制上传按「HOST_FILE_PUSH 之后紧随一帧 binary」配对。
 */

import { chatDatabase } from '@/entrypoints/sidepanel/core/context/chat-database';
import {
  checkWorkspaceLimits,
  indexWorkspaceEntries,
  isWorkspaceRelativePath,
  workspaceRoot,
  WorkspaceMissingChatError,
  type WorkspaceEntry,
  type WorkspaceSnapshot,
} from '@/utils/python-workspace/paths';
import { WebSocketClient } from '../ws/websocket-client';
import {
  HOST_CAPABILITIES,
  MessageType,
  type HostFilePushPayload,
  type HostSessionOpenPayload,
  type HostWorkspaceListPayload,
  type HostWorkspaceReadPayload,
  type WebSocketMessage,
} from '../ws/websocket-types';

const HOST_DIRS = ['inputs', 'outputs', 'results', 'content', 'references', 'scripts'] as const;

export interface HostSession {
  sessionId: string;
  chatId: string;
  title: string;
}

interface PendingPush {
  sessionId: string;
  path: string;
  size: number;
  correlationId?: string;
}

function baseEntries(): WorkspaceEntry[] {
  return HOST_DIRS.map(path => ({ path, blob: null }));
}

function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) && !value.includes('..');
}

export class HostSessionManager {
  private readonly sessions = new Map<string, HostSession>();
  private activeSessionId?: string;
  private pendingPush?: PendingPush;

  constructor(
    private readonly client: WebSocketClient,
    /** 任意工作区/会话活动回调（执行租约据此续期） */
    private readonly onActivity?: (sessionId: string) => void,
  ) {}

  chatIdOf(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.chatId;
  }

  async handleMessage(message: WebSocketMessage): Promise<void> {
    const correlationId = message.correlationId;
    try {
      switch (message.type) {
        case MessageType.HOST_SESSION_OPEN:
          await this.open(message.payload as HostSessionOpenPayload, correlationId);
          return;
        case MessageType.HOST_SESSION_CLOSE:
          this.close((message.payload as { sessionId?: string } | undefined)?.sessionId, correlationId);
          return;
        case MessageType.HOST_WORKSPACE_LIST:
          await this.list(message.payload as HostWorkspaceListPayload, correlationId);
          return;
        case MessageType.HOST_WORKSPACE_READ:
          await this.read(message.payload as HostWorkspaceReadPayload, correlationId);
          return;
        case MessageType.HOST_FILE_PUSH:
          this.beginPush(message.payload as HostFilePushPayload, correlationId);
          return;
        default:
          return;
      }
    } catch (error) {
      this.fail(correlationId, error);
    }
  }

  /** 二进制帧：只消费宿主会话文件推送，其余忽略（不影响既有下载通道） */
  handleBinary(data: ArrayBuffer): void {
    const pending = this.pendingPush;
    if (!pending) return;
    this.pendingPush = undefined;
    void this.commitPush(pending, data);
  }

  /** 创建/复用宿主会话（CLI 执行租约与旧 HOST_SESSION_OPEN 共用） */
  async ensureSession(payload: { sessionId: string; title?: string }): Promise<HostSession> {
    if (!payload || !isSessionId(payload.sessionId)) {
      throw new Error('HOST_SESSION_OPEN 需要合法的 sessionId');
    }
    const sessionId = payload.sessionId;
    const existing = this.sessions.get(sessionId);
    if (existing) {
      this.activeSessionId = sessionId;
      this.onActivity?.(sessionId);
      return existing;
    }

    const chatId = `anx-host-${sessionId}`.slice(0, 255);
    const title = payload.title?.trim() || `CLI 会话 ${sessionId}`;
    const now = Date.now();
    const meta = await chatDatabase.getSession(chatId);
    if (!meta) {
      await chatDatabase.createSession({
        chatId,
        title,
        createdAt: now,
        updatedAt: now,
        messageCount: 0,
        lastMessagePreview: '',
        agentId: '',
        agentName: '',
      });
    } else if (meta.title !== title) {
      await chatDatabase.patchSession(chatId, { title, updatedAt: now });
    }

    // 首次打开补齐标准目录；已有工作区保持原样（幂等）
    await chatDatabase.updateWorkspace(chatId, current => ({
      snapshot: current ?? { revision: crypto.randomUUID(), entries: baseEntries() },
      result: undefined,
    }));

    const session: HostSession = { sessionId, chatId, title };
    this.sessions.set(sessionId, session);
    this.activeSessionId = sessionId;
    this.onActivity?.(sessionId);
    return session;
  }

  private async open(payload: HostSessionOpenPayload, correlationId?: string): Promise<void> {
    const session = await this.ensureSession(payload);
    this.reply(MessageType.HOST_SESSION_OPENED, correlationId, {
      sessionId: session.sessionId,
      chatId: session.chatId,
      title: session.title,
      capabilities: [...HOST_CAPABILITIES],
    });
  }

  private close(sessionId: string | undefined, correlationId?: string): void {
    const target = sessionId ?? this.activeSessionId;
    if (target) {
      this.sessions.delete(target);
      if (this.activeSessionId === target) this.activeSessionId = undefined;
    }
    this.reply(MessageType.HOST_SESSION_CLOSED, correlationId, { sessionId: target ?? '' });
  }

  private sessionOrThrow(sessionId: string | undefined): HostSession {
    const id = sessionId ?? this.activeSessionId;
    const session = id ? this.sessions.get(id) : undefined;
    if (!session) throw new Error('宿主会话未打开（先发送 HOST_SESSION_OPEN）');
    return session;
  }

  private async snapshotOf(session: HostSession): Promise<WorkspaceSnapshot | undefined> {
    try {
      return await chatDatabase.readWorkspace(session.chatId);
    } catch (error) {
      if (error instanceof WorkspaceMissingChatError) throw new Error('宿主会话已不存在，请重新打开');
      throw error;
    }
  }

  private async list(payload: HostWorkspaceListPayload, correlationId?: string): Promise<void> {
    const session = this.sessionOrThrow(payload?.sessionId);
    this.onActivity?.(session.sessionId);
    const snapshot = await this.snapshotOf(session);
    const entries = (snapshot?.entries ?? baseEntries()).map(entry => ({
      path: entry.path,
      size: entry.blob?.size ?? 0,
      type: entry.blob ? ('file' as const) : ('dir' as const),
      ...(entry.mtime !== undefined ? { mtime: entry.mtime } : {}),
    }));
    this.reply(MessageType.HOST_WORKSPACE_LIST_RESULT, correlationId, {
      sessionId: session.sessionId,
      entries,
    });
  }

  private async read(payload: HostWorkspaceReadPayload, correlationId?: string): Promise<void> {
    const session = this.sessionOrThrow(payload?.sessionId);
    this.onActivity?.(session.sessionId);
    const path = payload?.path;
    if (!isWorkspaceRelativePath(path)) throw new Error('HOST_WORKSPACE_READ 需要合法的工作区相对路径');
    const snapshot = await this.snapshotOf(session);
    const entry = snapshot?.entries.find(item => item.path === path);
    if (!entry?.blob) throw new Error(`工作区文件不存在或不是文件: ${path}`);
    const buffer = await entry.blob.arrayBuffer();
    this.reply(MessageType.FILE_METADATA, correlationId, {
      fileName: path.slice(path.lastIndexOf('/') + 1),
      fileSize: buffer.byteLength,
      path,
      mime: entry.blob.type || 'application/octet-stream',
    });
    this.client.sendBinary(buffer);
  }

  private beginPush(payload: HostFilePushPayload, correlationId?: string): void {
    const session = this.sessionOrThrow(payload?.sessionId);
    const path = payload?.path;
    if (!isWorkspaceRelativePath(path)) throw new Error('HOST_FILE_PUSH 需要合法的工作区相对路径');
    if (path.split('/').includes('.anx')) throw new Error('不允许写入 .anx 元数据目录');
    if (!Number.isSafeInteger(payload.size) || payload.size < 0) throw new Error('HOST_FILE_PUSH size 无效');
    this.pendingPush = {
      sessionId: session.sessionId,
      path,
      size: payload.size,
      ...(correlationId ? { correlationId } : {}),
    };
  }

  private async commitPush(pending: PendingPush, data: ArrayBuffer): Promise<void> {
    try {
      if (data.byteLength !== pending.size) {
        throw new Error(`文件字节数不匹配（声明 ${pending.size}，实际 ${data.byteLength}）`);
      }
      const session = this.sessionOrThrow(pending.sessionId);
      this.onActivity?.(session.sessionId);
      const blob = new Blob([data]);
      await chatDatabase.updateWorkspace(session.chatId, current => {
        const entries = new Map((current?.entries ?? baseEntries()).map(entry => [entry.path, entry]));
        for (const dir of HOST_DIRS) {
          if (!entries.has(dir)) entries.set(dir, { path: dir, blob: null });
        }
        const existing = entries.get(pending.path);
        if (existing && !existing.blob) throw new Error(`目标是目录，不能写入文件: ${pending.path}`);
        const totalBytes = [...entries.values()].reduce((sum, entry) => sum + (entry.blob?.size ?? 0), 0)
          - (existing?.blob?.size ?? 0);
        checkWorkspaceLimits(entries.size + (existing ? 0 : 1), totalBytes + blob.size, blob.size);
        entries.set(pending.path, { path: pending.path, blob, mtime: Date.now() });
        const next = [...entries.values()];
        indexWorkspaceEntries(workspaceRoot(session.chatId), next);
        return { snapshot: { revision: crypto.randomUUID(), entries: next }, result: undefined };
      });
      this.reply(MessageType.HOST_FILE_PUSH_RESULT, pending.correlationId, {
        sessionId: session.sessionId,
        path: pending.path,
        size: blob.size,
      });
    } catch (error) {
      this.fail(pending.correlationId, error);
    }
  }

  private reply(type: string, correlationId: string | undefined, payload: unknown): void {
    const message: WebSocketMessage = {
      type,
      ...(correlationId ? { correlationId } : {}),
      payload,
    };
    this.client.send(message);
  }

  private fail(correlationId: string | undefined, error: unknown): void {
    const text = error instanceof Error ? error.message : String(error);
    console.error('[HostSession] 处理失败:', text);
    const message: WebSocketMessage = {
      type: 'ERROR',
      ...(correlationId ? { correlationId } : {}),
      payload: { message: text },
    };
    this.client.send(message);
  }
}
