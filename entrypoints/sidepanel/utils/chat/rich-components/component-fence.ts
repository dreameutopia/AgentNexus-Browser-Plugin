import { buildComponentView, VIEW_NODE_TYPES } from './component-view';
import { deriveChartOption } from './derive-chart';
import { isPlainObject, normalizeRichEnvelope, parseComponentJson, type NormalizedEnvelope } from './envelope';
import { buildFlowBlock } from './flow-diagram';
import { buildItemListBlock } from './item-list';

export interface ComponentFenceHost {
  inline: (text: string) => string;
  chart: (code: string, source: string) => string;
  native: (type: string, body: string) => string | null;
  column: (envelope: NormalizedEnvelope) => string | null;
  table: (envelope: NormalizedEnvelope) => string | null;
}

export function isViewFence(language: string): boolean {
  return language !== 'text' && VIEW_NODE_TYPES.some(type => type === language);
}

export function isClosedComponentFence(lines: string[], map: [number, number], marker: string): boolean {
  if (!/^(?:`{3,}|~{3,})$/.test(marker) || map[1] - map[0] < 2) return false;
  const opening = lines[map[0]] ?? '';
  const closing = lines[map[1] - 1] ?? '';
  const markerOffset = opening.indexOf(marker);
  if (markerOffset < 0) return false;
  const openingPrefix = opening.slice(0, markerOffset);
  const closingPrefix = closing.match(/^(?:[ \t]*>[ \t]?)+/)?.[0] ?? '';
  if (openingPrefix.split('>').length !== closingPrefix.split('>').length) return false;
  return new RegExp('^' + marker[0] + '{' + marker.length + ',}$').test(closing.slice(closingPrefix.length).trim());
}

export function buildComponentFence(code: string, host: ComponentFenceHost, hint = ''): string | null {
  const { inline } = host;
  const value = parseComponentJson(code);
  const wrapped = isPlainObject(value) && value.type == null
    ? [value.component, value.data].find(candidate => isPlainObject(candidate) && typeof candidate.type === 'string')
    : undefined;
  const root = wrapped ?? value;

  const leaf = (node: Record<string, unknown>): string | null => {
    const type = typeof node.type === 'string' ? node.type.trim().toLowerCase() : '';
    const body = node.text ?? node.code ?? node.content;
    if (typeof body === 'string') {
      const native = host.native(type, body);
      if (native) return native;
    }
    const parsed = normalizeRichEnvelope(node, true);
    if (!parsed.ok) return null;
    const { envelope } = parsed;
    if (envelope.type === 'chart') {
      return deriveChartOption(envelope).ok
        ? host.chart(JSON.stringify(node), envelope.source)
        : host.table(envelope);
    }
    return host.column(envelope) ?? host.table(envelope);
  };

  const view = (node: Record<string, unknown>) => buildComponentView(node, { leaf, inline });
  if (isPlainObject(root)) {
    const node = hint && root.type == null ? { ...root, type: hint } : root;
    const type = typeof node.type === 'string' ? node.type.trim().toLowerCase() : '';
    return (VIEW_NODE_TYPES.some(viewType => viewType === type) ? null : leaf(node)) ?? view(node);
  }
  if (Array.isArray(root)) {
    if (hint === 'checklist' || hint === 'resources' || hint === 'facts') return view({ type: hint, items: root });
    const tabular = root.length > 0 && root.every(item => Array.isArray(item) ||
      (isPlainObject(item) && !item.type && !item.children && !item.text));
    return tabular ? leaf({ type: 'table', rows: root }) : view({ type: hint || 'view', children: root });
  }

  const plain = typeof root === 'string' ? root : code.trim();
  if (!plain || plain.length > 20_000 || /^(?:[{"'`]|\[\s*(?:[\[{"'\d-]|\]))/.test(plain)) return null;
  if (/^(?:(?:graph|flowchart)\s+(?:TD|TB|BT|LR|RL)\b|(?:sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram)\s*\n)/.test(plain)) {
    const diagram = host.native('mermaid', plain);
    if (diagram) return diagram;
  }
  if (/(?:→|-->|⇒|↓)/.test(plain) && /\n[ \t]*\n/.test(plain)) {
    const flow = buildFlowBlock(plain, { renderInline: inline });
    if (flow) return flow;
  }
  if (/^\[[^\]\n]{1,48}\][ \t]+\S/m.test(plain)) {
    const cards = buildItemListBlock(plain, { layout: 'card', renderInline: inline });
    if (cards) return cards;
  }
  return view({ type: 'text', text: plain });
}
