/**
 * 预览入口：CLI 执行权限占用浮层（HostLeaseOverlay）+ 二次确认（AppDialog）
 *
 * 走生产组件路径（HostLeaseOverlay.vue + AppDialog.vue + use-app-dialog 单例），
 * 仅 chrome.runtime.sendMessage 用内存桩模拟 lease 查询 / 自助释放：
 *   - 默认返回 12 分钟剩余的活跃 lease，浮层常驻；
 *   - 点「解除执行权限」→ showConfirm 二次确认 → 确认后桩记录释放并清空 lease；
 *   - 控制条可切「60 秒内警告态」与「重置 lease」。
 */
import { createApp, h } from 'vue';
import HostLeaseOverlay from '../entrypoints/sidepanel/components/feedback/HostLeaseOverlay.vue';
import AppDialog from '../entrypoints/sidepanel/components/feedback/AppDialog.vue';
import { setLocale } from '../utils/i18n';

setLocale('zh-CN');

interface LeaseSnapshot {
  executionId: string;
  sessionId: string;
  chatId: string;
  title?: string;
  workspaceRoot: string;
  acquiredAt: number;
  lastActivityAt: number;
  expiresAt: number;
  ttlMs: number;
}

let lease: LeaseSnapshot | null = null;
let releaseCount = 0;

function resetLease(ttlMs = 12 * 60 * 1000 + 3000): void {
  const now = Date.now();
  lease = {
    executionId: 'JUKS',
    sessionId: 'preview-session',
    chatId: 'preview-chat',
    workspaceRoot: '/home/user/workspaces/anx-jd-demo',
    acquiredAt: now - 90_000,
    lastActivityAt: now,
    expiresAt: now + ttlMs,
    ttlMs: 15 * 60 * 1000,
  };
  setHint('lease 已重置（12 分钟剩余）');
}

function setHint(text: string): void {
  const el = document.getElementById('lease-hint');
  if (el) el.textContent = text;
}

(globalThis as unknown as { chrome: unknown }).chrome = {
  runtime: {
    sendMessage: async (message: { type?: string }) => {
      if (message?.type === 'HOST_LEASE_QUERY') {
        return { ok: true, lease };
      }
      if (message?.type === 'HOST_LEASE_SELF_RELEASE') {
        lease = null;
        releaseCount += 1;
        setHint(`已执行解除 #${releaseCount} → 浮层应立即消失`);
        return { ok: true };
      }
      return { ok: false };
    },
  },
};

resetLease();

(globalThis as unknown as { __leaseShort: () => void }).__leaseShort = () => {
  if (!lease) {
    setHint('当前无 lease，先点「重置 lease」');
    return;
  }
  lease = { ...lease, expiresAt: Date.now() + 45_000 };
  setHint('剩余时间已压到 45 秒 → 倒计时应变琥珀色（警告态）');
};

(globalThis as unknown as { __leaseReset: () => void }).__leaseReset = resetLease;

createApp({
  render: () => h('div', [h(HostLeaseOverlay), h(AppDialog)]),
}).mount('#lease-root');
