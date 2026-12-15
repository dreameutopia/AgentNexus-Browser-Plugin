import { isPlainObject } from './envelope';
import { escapeHtml } from './html-escape';
import { richT } from './i18n';
import { evaluate, formatSimulationValue, normalizeSimulation } from './simulation';

export const VIEW_NODE_TYPES = [
  'view', 'stack', 'grid', 'tabs', 'compare', 'panel', 'details', 'text',
  'quiz', 'simulator', 'facts', 'checklist', 'resources',
] as const;

const NODE_ALIASES = new Map([
  ['accordion', 'details'], ['disclosure', 'details'], ['comparison', 'compare'],
  ['group', 'stack'], ['links', 'resources'], ['key-value', 'facts'], ['task-list', 'checklist'],
]);

const MAX_NODES = 64;
const MAX_DEPTH = 5;
const MAX_CHILDREN = 16;

interface ViewRenderers {
  leaf: (record: Record<string, unknown>) => string | null;
  inline: (text: string) => string;
}

function stringOf(value: unknown, max = 2400): string {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length <= max ? text : text.slice(0, max) + '…';
}

function scalar(value: unknown): string {
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : stringOf(value);
}

function textBlock(text: string, inline: ViewRenderers['inline']): string {
  return text ? `<div class="rich-view-text">${inline(text)}</div>` : '';
}

function resourceLink(destination: string, label: string): string {
  try {
    const url = new URL(destination);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) {
      return `<a class="md-ext-link" href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(label)}</a>`;
    }
  } catch { /* Keep a readable label when a link cannot be navigated safely. */ }
  return escapeHtml(label);
}

export function buildComponentView(root: Record<string, unknown>, renderers: ViewRenderers): string | null {
  const { inline, leaf } = renderers;
  let count = 0;
  let omitted = false;

  const render = (value: unknown, depth: number): string => {
    if (++count > MAX_NODES || depth > MAX_DEPTH) {
      omitted = true;
      return '';
    }
    if (typeof value === 'string') return textBlock(stringOf(value), inline);
    if (!isPlainObject(value)) return '';

    const rawType = stringOf(value.type ?? value.kind, 40).toLowerCase();
    const type = NODE_ALIASES.get(rawType) ?? rawType;
    const title = stringOf(value.title ?? value.label ?? value.name ?? value.question, 100);
    const body = stringOf(value.text ?? value.description ?? value.body ?? value.content
      ?? (type === 'details' ? value.answer : undefined));
    const fallback = stringOf(value.fallback) || body;
    const source = stringOf(value.source, 200);
    const heading = title ? `<div class="rich-view-title">${escapeHtml(title)}</div>` : '';
    const footnote = source ? `<div class="component-block-source">${escapeHtml(richT().sourceLabel + source)}</div>` : '';

    const children = value.children ?? value.items ?? value.sections ?? value.panels ??
      ((type === 'compare' || type === 'tabs') ? value.options : undefined) ?? value.content;
    const entries: unknown[] = Array.isArray(children) ? children.slice(0, MAX_CHILDREN)
      : isPlainObject(children) ? Object.entries(children).slice(0, MAX_CHILDREN).map(([label, entry]) =>
        isPlainObject(entry) ? { label, ...entry }
          : type === 'resources' ? { label, url: entry }
          : type === 'checklist' && typeof entry === 'boolean' ? { label, done: entry }
          : { label, text: scalar(entry) }) : [];
    if (Array.isArray(children) && children.length > entries.length) omitted = true;

    if (type === 'facts' || type === 'checklist' || type === 'resources') {
      const rows = entries.flatMap(entry => {
        const item: Record<string, unknown> = isPlainObject(entry) ? entry
          : type === 'facts' && Array.isArray(entry) ? { label: entry[0], value: entry[1] }
          : type === 'resources' && typeof entry === 'string' ? { url: entry } : { text: entry };
        const detail = scalar(item.value ?? item.description ?? item.note ?? item.text);
        const url = stringOf(item.url ?? item.href, 2048);
        const label = stringOf(item.label ?? item.title ?? item.name, 160);
        if (type === 'facts') {
          return label && detail ? [`<div><dt>${escapeHtml(label)}</dt><dd>${inline(detail)}</dd></div>`] : [];
        }
        const caption = label || (type === 'resources' ? url : detail);
        if (!caption) return [];
        const note = caption !== detail ? textBlock(detail, inline) : '';
        if (type === 'resources') {
          return [`<li>${resourceLink(url, caption)}${note}</li>`];
        }
        const done = item.checked === true || item.done === true;
        return [`<li><button type="button" class="rich-checklist-item" aria-pressed="${done}">${escapeHtml(caption)}</button>${note}</li>`];
      });
      if (rows.length) {
        const tag = type === 'facts' ? 'dl' : 'ul';
        return `<div class="rich-view-group">${heading}${textBlock(body, inline)}` +
          `<${tag} class="rich-view-${type}">${rows.join('')}</${tag}>${footnote}</div>`;
      }
    }

    if (type === 'tabs' || type === 'compare') {
      const panels = entries.flatMap(entry => {
        const label = isPlainObject(entry) ? stringOf(entry.title ?? entry.label ?? entry.name, 100) : '';
        const content = render(isPlainObject(entry) && (entry.type == null || entry.type === 'panel')
          ? { ...entry, type: 'panel', title: '', label: '', name: '' } : entry, depth + 1);
        if (!content) return [];
        return [`<section class="rich-view-panel"><div class="rich-view-panel-title">${escapeHtml(label)}</div>${content}</section>`];
      });
      if (panels.length) {
        const layout = type === 'tabs' && panels.length > 1 ? 'tabs' : 'compare';
        return `<div class="rich-view-group">${heading}${textBlock(body, inline)}` +
          `<div class="rich-view-${layout}">${panels.join('')}</div>${footnote}</div>`;
      }
    }

    if (type === 'quiz') {
      const question = stringOf(value.question) || title;
      const rawOptions = value.options ?? value.choices;
      const choices = Array.isArray(rawOptions) ? rawOptions.slice(0, 8) : [];
      const options = choices.map(option => stringOf(isPlainObject(option) ? option.label ?? option.text : option, 300));
      const marked = choices.flatMap((option, index) => isPlainObject(option) && option.correct === true ? [index] : []);
      const picked = typeof value.answer === 'string' ? value.answer.trim() : '';
      const labelMatch = picked ? options.indexOf(picked) : -1;
      const answer = Number.isInteger(value.answer) ? value.answer : labelMatch >= 0
        && options.lastIndexOf(picked) === labelMatch ? labelMatch
        : value.answer == null && marked.length === 1 ? marked[0] : undefined;
      const explanation = stringOf(value.explanation);
      if (question && options.filter(Boolean).length >= 2 && typeof answer === 'number' && Number.isInteger(answer) && options[answer]) {
        const buttons = options.map((option, index) => option
          ? `<button type="button" class="rich-quiz-choice" aria-pressed="false" data-choice="${index}">${escapeHtml(option)}</button>`
          : '').join('');
        const hint = explanation ? textBlock(explanation, inline) : '';
        return `<div class="rich-view-group rich-quiz" data-answer="${answer}">` +
          `<div class="rich-view-title">${escapeHtml(question)}</div>${textBlock(body, inline)}` +
          `<div class="rich-quiz-choices">${buttons}</div><div class="rich-quiz-status" aria-live="polite"></div>` +
          `<details class="rich-quiz-answer"><summary>${escapeHtml(richT().showAnswer)}</summary>` +
          `<div>${escapeHtml(options[answer])}</div>${hint}</details>${footnote}</div>`;
      }
      const readable = [question, ...options.filter(Boolean), explanation].filter(Boolean).join('\n');
      if (readable) return textBlock(readable, inline) + footnote;
    }

    if (type === 'simulator') {
      const config = normalizeSimulation(value);
      if (config) {
        const initial = new Map(config.controls.map(control => [control.id, control.value]));
        const results = config.outputs.map(result => `<div class="rich-sim-result">` +
          `<span>${escapeHtml(result.label)}</span><strong>${escapeHtml(formatSimulationValue(evaluate(result.expr, initial), result.unit))}</strong></div>`
        ).join('');
        // Pass only validated declarative data through the sanitizer. Controls are created by the host.
        const encoded = escapeHtml(JSON.stringify({ controls: config.controls,
          outputs: config.outputs.map(result => ({ ...result, ...result.range })) }));
        return `<div class="rich-view-group rich-simulator" data-simulation="${encoded}">` +
          heading + textBlock(body, inline) + `<div class="rich-sim-controls"></div>` +
          `<div class="rich-sim-results" aria-live="polite">${results}</div>${footnote}</div>`;
      }
    }

    if (!VIEW_NODE_TYPES.some(nodeType => nodeType === type)) {
      const html = leaf(value);
      if (html) return html;
    }

    const content = textBlock(body || fallback, inline) + entries.map(child => render(child, depth + 1)).join('');
    if (!content && (!title || type !== 'panel')) return '';
    if (type === 'details' && content) {
      return `<details class="rich-view-details"${value.open === true ? ' open' : ''}><summary>${escapeHtml(title || richT().viewDetails)}</summary>${content}${footnote}</details>`;
    }
    const layout = type === 'grid' ? 'rich-view-grid' : 'rich-view-stack';
    return `<div class="rich-view-group">${heading}<div class="${layout}">${content}</div>${footnote}</div>`;
  };

  const content = render(root, 0);
  if (!content) return null;
  const notice = omitted ? `<div class="rich-view-text">${escapeHtml(richT().itemsTruncated)}</div>` : '';
  return `<div class="rich-view">${content}${notice}</div>\n`;
}
