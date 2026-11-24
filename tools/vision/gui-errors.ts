import type { ToolResult } from '@/common/tool-handler';

export type GuiErrorCode = 'INVALID_ARGUMENT' | 'UNSUPPORTED_CONTEXT' | 'TARGET_UNAVAILABLE' |
  'STALE_SCREENSHOT' | 'TARGET_CHANGED' | 'GEOMETRY_CHANGED' | 'INVALID_SCREENSHOT' | 'FOCUS_CHANGED' |
  'TIMEOUT' | 'CANCELLED' | 'TRANSPORT_ERROR' | 'ANNOTATION_ERROR' | 'CLEANUP_FAILED' | 'INTERNAL_ERROR';

export const DEFAULT_GUI_RECOVERY =
  'Capture a fresh screenshot, inspect the current state, and decide whether to continue.';

/** 参数类失败的统一修复提示——多数 INVALID_ARGUMENT 都在"少字段/多字段/值域不对"之间。 */
export const DEFAULT_ARGUMENT_HINT =
  'Fix the rejected field and call the tool again with only the fields listed for that action.';

/** 参数错误的恢复建议：页面状态没有变化——重拍截图修不了参数，只会白耗一轮。 */
export const ARGUMENT_RECOVERY =
  'The page state is unchanged: fix the rejected argument as the message says and call the tool again. A new screenshot is not required and will not help.';

export class GuiError extends Error {
  readonly code: GuiErrorCode;
  readonly details: Record<string, unknown>;
  readonly recovery: string;
  readonly hint?: string;
  constructor(code: GuiErrorCode, message: string,
    details: Record<string, unknown> = {},
    recovery?: string,
    hint?: string) {
    super(message); this.name = 'GuiError';
    this.code = code;
    this.details = details;
    // 参数错误的默认恢复建议必须指向"改参数"而不是"重拍截图"——
    // 曾经把「Capture a fresh screenshot」当成所有错误的通用建议，
    // 模型在参数类型错误上照着换新截图重发同一条坏参数，死循环而不得其解。
    this.recovery = recovery ?? (code === 'INVALID_ARGUMENT' ? ARGUMENT_RECOVERY : DEFAULT_GUI_RECOVERY);
    this.hint = hint;
  }
}

/** 把可读的诊断细节压进消息本身——模型常常只看得到 error 字符串，
 *  关键信息（允许字段、失败位置）必须在这一行里出现，否则模型无法自我纠正。 */
function summarizeDetails(details: Record<string, unknown>): string {
  const parts: string[] = [];
  const list = (value: unknown): string | undefined =>
    Array.isArray(value) && value.length
      ? value.filter(v => typeof v === 'string' || typeof v === 'number').join(', ')
      : undefined;
  const allowed = list(details.allowedFields);
  if (allowed) parts.push(`allowed fields: ${allowed}`);
  const actions = list(details.actions);
  if (actions) parts.push(`supported actions: ${actions}`);
  const fields = list(details.fields);
  if (fields) parts.push(`rejected fields: ${fields}`);
  if (typeof details.argIndex === 'number') parts.push(`arg index: ${details.argIndex}`);
  if (typeof details.argPath === 'string') parts.push(`at ${details.argPath}`);
  if (typeof details.operation === 'string') parts.push(`operation: ${details.operation}`);
  if (typeof details.reason === 'string') parts.push(`reason: ${details.reason}`);
  // 字段级诊断：模型要能一眼看出「哪个字段、期望什么、实际收到什么」，
  // 否则它会把类型错误误读成数值/单位问题（实测：把 point 传成 JSON 字符串后，
  // 连续三次把 59 改成 59.0 重试，越改越偏）。
  if (typeof details.field === 'string') parts.push(`field: ${details.field}`);
  if (typeof details.expected === 'string') parts.push(`expected: ${details.expected}`);
  if (typeof details.receivedType === 'string') parts.push(`received: ${details.receivedType}`);
  if (typeof details.receivedValue === 'string') parts.push(`received value: ${details.receivedValue}`);
  if (typeof details.min === 'number' && typeof details.max === 'number')
    parts.push(`allowed range: [${details.min}, ${details.max}]`);
  return parts.length ? ` (${parts.join('; ')})` : '';
}

/**
 * 把参数类失败补齐成「只看 error 一行就能自我纠正」的形态。
 *
 * 契约（README「可分析的错误结果」与 vision_gui 提示词共同承诺）：
 * 每条 INVALID_ARGUMENT 都要内联——允许字段、被拒字段/期望形态、一句话修法。
 * 分散在各校验函数里的旧抛法（裸 Error、无 details 的 GuiError）都从这里补齐，
 * 避免「模型看得见错误、看不见怎么改」。
 */
export function enrichArgumentError(
  error: unknown,
  allowedFields: readonly string[],
  action?: string,
): GuiError {
  if (error instanceof GuiError && error.code !== 'INVALID_ARGUMENT') return error;
  const base = error instanceof Error ? error.message : String(error);
  const details = error instanceof GuiError ? error.details : {};
  const hint = error instanceof GuiError ? error.hint : undefined;
  return new GuiError(
    'INVALID_ARGUMENT',
    base,
    { ...details, allowedFields: details.allowedFields ?? [...allowedFields] },
    ARGUMENT_RECOVERY,
    hint ?? `Fix the rejected value as the message says, then resend the call${action ? ` for action="${action}"` : ''} with the same fields.`,
  );
}

/** A failed dispatch can have side effects. Never label an interaction safe to retry. */
export function guiFailure(error: unknown, context: Record<string, unknown> = {}): ToolResult {
  const known = error instanceof GuiError;
  const code = known ? error.code : 'INTERNAL_ERROR';
  const base = error instanceof Error ? error.message : String(error);
  const details = known ? error.details : {};
  const hint = known
    ? error.hint
    : 'The tool failed in an unexpected way; capture a fresh screenshot before retrying.';
  const recovery = known ? error.recovery : 'Inspect the latest screenshot before continuing.';
  // 摘要并入消息：只看得到 error 字符串时，诊断信息依然完整。
  const message = `${base}${summarizeDetails(details)}${hint ? ` Fix: ${hint}` : ''}`;
  const diagnostic = { code, message, ...context, details,
    hint, recovery, retryAutomatically: false, retryable: false };
  return { success: false, isError: true, error: `[${code}] ${message}`, data: { diagnostic },
    content: [{ type: 'text', text: JSON.stringify(diagnostic) }],
    // 诊断只在 data 里一份（content 是它的 JSON 副本）——正题在 data
    primary: 'data' };
}

/** Bound waiting without allowing a timed-out command to be followed by more input. */
export async function bounded<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new GuiError('TIMEOUT', `${label} timed out after ${timeoutMs}ms`,
        { operation: label, outcomeUncertain: true },
        DEFAULT_GUI_RECOVERY,
        'Wait for the page to settle, then capture a fresh screenshot and retry once.')), timeoutMs);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

/** Run cleanup on success/failure without unreachable post-finally checks or masked root causes. */
export async function withGuiCleanup<T>(work: () => Promise<T>, cleanup: () => Promise<void>): Promise<T> {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try { outcome = { ok: true, value: await work() }; }
  catch (error) { outcome = { ok: false, error }; }
  try { await cleanup(); }
  catch (error) {
    const failure = error instanceof GuiError ? error : new GuiError('CLEANUP_FAILED', String(error));
    const primary = !outcome.ok ? outcome.error : undefined;
    throw new GuiError('CLEANUP_FAILED', failure.message, { ...failure.details,
      primaryFailure: primary instanceof Error ? { message: primary.message, ...(primary instanceof GuiError ? { code: primary.code, details: primary.details } : {}) } : primary,
      outcomeUncertain: true }, failure.recovery, failure.hint);
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
