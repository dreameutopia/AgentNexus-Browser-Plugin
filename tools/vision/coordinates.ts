import { ARGUMENT_RECOVERY, GuiError } from './gui-errors';
/** One public contract: full screenshot-relative x/y, inclusive 0..1000. */
export interface RelativePoint { x: number; y: number }
export interface Viewport {
  /** Full CSS viewport INCLUDING scrollbar gutters; matches the uncropped screenshot. */
  width: number; height: number; pageX: number; pageY: number; scale: number;
  devicePixelRatio?: number; contentWidth?: number; contentHeight?: number; zoom?: number;
}
export function finiteRange(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    throw new GuiError('INVALID_ARGUMENT', `${name} must be a finite number in [${min}, ${max}]`,
      { field: name, min, max, receivedType: typeof value, receivedValue: previewValue(value) },
      ARGUMENT_RECOVERY,
      `Send ${name} as a number between ${min} and ${max} (0..1000 normalized for coordinates, not raw pixels).`);
  return value;
}
/** 坐标参数的期望形态——描述、报错与 schema 共用同一句措辞，避免三处各说一套。 */
export const POINT_EXPECTATION =
  'object {x:number,y:number} in 0..1000 normalized screenshot coordinates';
export const REGION_EXPECTATION =
  'object {x:number,y:number,width:number,height:number} in 0..1000 normalized screenshot coordinates';

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}
/** 收到的值截断成可读预览——错误行要能让人看出「我到底发了什么」。 */
function previewValue(value: unknown): string {
  let text: string;
  try { text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value); }
  catch { text = String(value); }
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}
/**
 * 弱函数调用模型常把嵌套对象（point/region）序列化成 JSON 字符串发过来。
 * 这类调用意图明确、代价为零——解析后仍是同一份坐标，直接归一化即可；
 * 解析不出 {x,y} 才按类型错误拒绝，并说清「收到的是什么、期望什么、怎么改」。
 */
export function coerceJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch { /* 不是 JSON 对象——按类型错误处理 */ }
  return undefined;
}
export function relativePoint(value: unknown): RelativePoint {
  const candidate = coerceJsonObject(value) ?? value;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
    throw new GuiError('INVALID_ARGUMENT', `point must be ${POINT_EXPECTATION}; received ${describeType(value)}`,
      { field: 'point', expected: POINT_EXPECTATION, receivedType: describeType(value), receivedValue: previewValue(value) },
      ARGUMENT_RECOVERY,
      'Send point as a JSON object, e.g. {"x":500,"y":500} — never as a JSON-encoded string.');
  if (Object.keys(candidate).some(k => k !== 'x' && k !== 'y'))
    throw new GuiError('INVALID_ARGUMENT', `point must be ${POINT_EXPECTATION}; received extra keys`,
      { field: 'point', expected: POINT_EXPECTATION, receivedType: 'object',
        receivedValue: Object.keys(candidate).join(', ') },
      ARGUMENT_RECOVERY,
      'Send point as {"x":<number>,"y":<number>} with no extra keys.');
  const p = candidate as unknown as RelativePoint;
  return { x: finiteRange(p.x, 'point.x', 0, 1000), y: finiteRange(p.y, 'point.y', 0, 1000) };
}
export function toViewport(value: unknown, viewport: Viewport): RelativePoint {
  const p = relativePoint(value);
  finiteRange(viewport.width, 'viewport width', 1, 100000);
  finiteRange(viewport.height, 'viewport height', 1, 100000);
  // 1000 denotes the far edge; move inside the last CSS pixel for hit testing.
  return { x: Math.min(viewport.width - 0.5, p.x * viewport.width / 1000),
    y: Math.min(viewport.height - 0.5, p.y * viewport.height / 1000) };
}
/** Smooth acceleration/deceleration, small perpendicular curve, exact endpoints. */
export function motionPath(from: RelativePoint, to: RelativePoint, steps: number, bend = 0): RelativePoint[] {
  if (!Number.isInteger(steps) || steps < 1 || steps > 1000 || !Number.isFinite(bend)) throw new GuiError('INVALID_ARGUMENT', 'Invalid motion path parameters');
  return Array.from({ length: steps }, (_, i) => {
    const t = (i + 1) / steps, s = t * t * (3 - 2 * t);
    const curve = Math.sin(Math.PI * t) * bend;
    const dx = to.x - from.x, dy = to.y - from.y, length = Math.hypot(dx, dy) || 1;
    return i === steps - 1 ? { ...to } : {
      x: from.x + dx * s - dy / length * curve,
      y: from.y + dy * s + dx / length * curve,
    };
  });
}

export function pngDimensions(base64: unknown): { width: number; height: number } {
  if (typeof base64 !== 'string' || base64.length < 44 || base64.length > 64 * 1024 * 1024)
    throw new GuiError('INVALID_SCREENSHOT', 'Screenshot PNG is empty, truncated or exceeds 48 MiB');
  let bytes: string;
  try { bytes = atob(base64.slice(0, 44)); } catch { throw new GuiError('INVALID_SCREENSHOT', 'Invalid PNG base64 header'); }
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!signature.every((v, i) => bytes.charCodeAt(i) === v) || bytes.slice(12, 16) !== 'IHDR')
    throw new GuiError('INVALID_SCREENSHOT', 'Screenshot must be a PNG with an IHDR header');
  const uint = (offset: number) => Array.from(bytes.slice(offset, offset + 4)).reduce((v, c) => v * 256 + c.charCodeAt(0), 0);
  const width = uint(16), height = uint(20);
  if (uint(8) !== 13 || width < 1 || height < 1 || width > 32768 || height > 32768)
    throw new GuiError('INVALID_SCREENSHOT', 'Invalid or unsupported PNG dimensions', { width, height });
  return { width, height };
}

export function verifyScreenshotGeometry(image: { width: number; height: number }, viewport: Viewport): void {
  const dpr = finiteRange(viewport.devicePixelRatio, 'devicePixelRatio', 0.1, 16);
  if (Math.abs(image.width - viewport.width * dpr) > 1.1 || Math.abs(image.height - viewport.height * dpr) > 1.1)
    throw new GuiError('INVALID_SCREENSHOT', 'PNG bounds do not match the captured CSS viewport; refusing uncertain coordinates',
      { image, viewport, expectedPixels: { width: viewport.width * dpr, height: viewport.height * dpr } });
}

export function sameViewport(a: Viewport, b: Viewport): boolean {
  return (['width','height','pageX','pageY','scale','devicePixelRatio','contentWidth','contentHeight','zoom'] as const)
    .every(k => a[k] === undefined && b[k] === undefined ||
      typeof a[k] === 'number' && typeof b[k] === 'number' && Math.abs(a[k]! - b[k]!) < 0.01);
}
