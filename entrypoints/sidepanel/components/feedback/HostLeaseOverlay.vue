<template>
  <div v-if="lease" class="anx-lease-mask" role="dialog" aria-modal="true" aria-label="CLI 执行权限占用中">
    <div class="anx-lease-card">
      <div class="anx-lease-badge">CLI 执行中</div>

      <div class="anx-lease-label">执行 ID</div>
      <div class="anx-lease-id">{{ lease.executionId }}</div>

      <p class="anx-lease-tip">
        浏览器正由本地 CLI 占用，插件侧暂不可操作。最后一次工具调用后 15 分钟无活动将自动释放。
      </p>

      <dl class="anx-lease-meta">
        <div class="anx-lease-row">
          <dt>工作区</dt>
          <dd :title="lease.workspaceRoot">{{ workspaceName }}</dd>
        </div>
        <div class="anx-lease-row">
          <dt>剩余时间</dt>
          <dd class="anx-lease-countdown" :class="{ 'is-warning': remainingMs <= 60_000 }">{{ countdown }}</dd>
        </div>
      </dl>

      <button class="anx-lease-release" type="button" @click="release">解除执行权限</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { showConfirm } from '../../composables/use-app-dialog';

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

const lease = ref<LeaseSnapshot | null>(null);
const now = ref(Date.now());
let pollTimer: ReturnType<typeof setInterval> | undefined;
let tickTimer: ReturnType<typeof setInterval> | undefined;
let disposed = false;

const remainingMs = computed(() => Math.max(0, (lease.value?.expiresAt ?? 0) - now.value));

const countdown = computed(() => {
  const totalSeconds = Math.ceil(remainingMs.value / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
});

const workspaceName = computed(() => {
  const root = lease.value?.workspaceRoot ?? '';
  const parts = root.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? root;
});

async function refresh(): Promise<void> {
  if (disposed) return;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'HOST_LEASE_QUERY' }) as
      | { ok?: boolean; lease?: LeaseSnapshot | null }
      | undefined;
    const next = response?.ok ? (response.lease ?? null) : null;
    now.value = Date.now();
    lease.value = next && next.expiresAt > now.value ? next : null;
  } catch {
    // 后台未就绪时保持上一次状态，下一轮重试
  }
}

async function release(): Promise<void> {
  // 解除占用会中断本地 CLI 的浏览器会话，须二次确认（AppDialog 位于 11000 层，盖在本浮层之上）
  const confirmed = await showConfirm(
    '解除后本地 CLI 将失去浏览器控制权，插件侧恢复可操作。确定要解除吗？',
    '解除执行权限',
    'warn',
    { confirmText: '解除', cancelText: '取消' },
  );
  if (!confirmed) return;
  try {
    await chrome.runtime.sendMessage({ type: 'HOST_LEASE_SELF_RELEASE' });
  } finally {
    lease.value = null;
  }
}

onMounted(() => {
  void refresh();
  pollTimer = setInterval(() => { void refresh(); }, 3000);
  tickTimer = setInterval(() => {
    now.value = Date.now();
    if (lease.value && lease.value.expiresAt <= now.value) lease.value = null;
  }, 1000);
});

onUnmounted(() => {
  disposed = true;
  if (pollTimer) clearInterval(pollTimer);
  if (tickTimer) clearInterval(tickTimer);
});
</script>

<style scoped>
/* 淡色调与 AppDialog 统一：白卡 + 浅灰层次 + 蓝色主色，警示态用琥珀/红 */
.anx-lease-mask {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(17, 24, 39, 0.4);
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  animation: anxLeaseFadeIn 0.18s ease;
}

.anx-lease-card {
  width: 100%;
  max-width: 340px;
  padding: 24px 22px 20px;
  border-radius: 16px;
  background: #ffffff;
  box-shadow: 0 20px 40px -8px rgba(0, 0, 0, 0.16);
  color: #111827;
  text-align: center;
  animation: anxLeaseSlideIn 0.2s ease;
}

.anx-lease-badge {
  display: inline-block;
  padding: 4px 12px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.06em;
  color: #2563eb;
  background: #eff6ff;
  border: 1px solid #dbeafe;
}

.anx-lease-label {
  margin-top: 16px;
  font-size: 11px;
  letter-spacing: 0.18em;
  color: #9ca3af;
}

.anx-lease-id {
  margin-top: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 36px;
  font-weight: 700;
  letter-spacing: 0.22em;
  line-height: 1.1;
  color: #059669;
}

.anx-lease-tip {
  margin: 14px 0 0;
  font-size: 12px;
  line-height: 1.7;
  color: #6b7280;
}

.anx-lease-meta {
  margin: 16px 0 0;
  padding: 12px 14px;
  border-radius: 10px;
  background: #f9fafb;
  border: 1px solid #e5e7eb;
  text-align: left;
}

.anx-lease-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
}

.anx-lease-row + .anx-lease-row {
  margin-top: 8px;
}

.anx-lease-row dt {
  color: #6b7280;
  flex: none;
}

.anx-lease-row dd {
  margin: 0;
  color: #111827;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.anx-lease-countdown {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  color: #2563eb !important;
}

.anx-lease-countdown.is-warning {
  color: #d97706 !important;
}

.anx-lease-release {
  margin-top: 18px;
  width: 100%;
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #374151;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.anx-lease-release:hover {
  background: #fef2f2;
  border-color: #fecaca;
  color: #dc2626;
}

.anx-lease-release:focus-visible {
  outline: 2px solid #2563eb;
  outline-offset: 2px;
}

@keyframes anxLeaseFadeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes anxLeaseSlideIn {
  from { transform: scale(0.96) translateY(8px); opacity: 0; }
  to { transform: scale(1) translateY(0); opacity: 1; }
}
</style>
