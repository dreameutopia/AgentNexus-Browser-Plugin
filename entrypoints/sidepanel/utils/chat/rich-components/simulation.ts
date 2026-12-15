/** A bounded arithmetic expression tree. The model supplies only JSON data. */
import { isPlainObject } from './envelope';

type Expression = number | string | [string, ...Expression[]];

const operators = new Map<string, (a: number, b: number) => number>([
  ['+', (a, b) => a + b], ['-', (a, b) => a - b],
  ['*', (a, b) => a * b], ['/', (a, b) => a / b],
  ['pow', Math.pow], ['min', Math.min], ['max', Math.max],
]);

function expression(value: unknown, ids: Set<string>, depth = 0): value is Expression {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return ids.has(value);
  return depth < 6 && Array.isArray(value) && value.length === 3 &&
    operators.has(value[0]) && expression(value[1], ids, depth + 1) && expression(value[2], ids, depth + 1);
}

export function evaluate(value: Expression, variables: ReadonlyMap<string, number>): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return variables.get(value) ?? NaN;
  const [operator, left, right] = value;
  return operators.get(operator)!(evaluate(left, variables), evaluate(right, variables));
}

interface Control {
  id: string;
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
}

export function normalizeSimulation(node: Record<string, unknown>) {
  const rawControls = node.controls ?? node.inputs;
  const rawOutputs = node.outputs ?? node.results;
  const controlItems = Array.isArray(rawControls) ? rawControls
    : isPlainObject(rawControls) ? Object.entries(rawControls).map(([id, control]) =>
      isPlainObject(control) ? { id, ...control } : { id, range: control }) : [];
  const outputItems = Array.isArray(rawOutputs) ? rawOutputs
    : isPlainObject(rawOutputs) ? Object.entries(rawOutputs).map(([label, output]) =>
      isPlainObject(output) ? { label, ...output } : { label, expr: output }) : [];
  const ids = new Set<string>();
  const controls: Control[] = [];
  for (const control of controlItems.slice(0, 6)) {
    if (!isPlainObject(control)) continue;
    const { id, step, value, label } = control;
    const range = Array.isArray(control.range) ? control.range : [];
    const min = control.min ?? range[0];
    const max = control.max ?? range[1];
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_]{0,23}$/i.test(id) || ids.has(id) ||
        typeof min !== 'number' || typeof max !== 'number' ||
        !Number.isFinite(max - min) || max <= min) continue;
    const increment = typeof step === 'number' && Number.isFinite(step) && step > 0 && step <= max - min
      ? step : (max - min) / 100 || max - min;
    const initial = typeof value === 'number' && Number.isFinite(value) ? value : min;
    const bounded = Math.max(min, Math.min(max, initial));
    ids.add(id);
    controls.push({ id, label: typeof label === 'string' ? label.trim().slice(0, 100) || id : id,
      min, max, step: increment, value: bounded });
  }
  const outputs = outputItems.slice(0, 6).flatMap(output => {
    const expr = isPlainObject(output) ? output.expr ?? output.formula : undefined;
    if (!isPlainObject(output) || typeof output.label !== 'string' || !output.label.trim() ||
        !expression(expr, ids)) return [];
    const { min, max } = output;
    const range = typeof min === 'number' && typeof max === 'number' &&
      Number.isFinite(max - min) && max > min ? { min, max } : null;
    return [{ label: output.label.trim().slice(0, 100), expr,
      unit: typeof output.unit === 'string' ? output.unit.trim().slice(0, 24) : '', range }];
  });
  return controls.length && outputs.length ? { controls, outputs } : null;
}

export function formatSimulationValue(value: number, unit = ''): string {
  if (!Number.isFinite(value)) return '—';
  const formatted = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 7 }).format(value);
  return unit ? `${formatted} ${unit}` : formatted;
}
