/**
 * 卡片式流程 / 分层图（```flow 原生围栏）解析 + 可信 HTML 构建
 *
 * ==================== 语法（模型侧；教学文案见 rich-output-prompt.ts）====================
 *
 *   ```flow
 *   Spring Boot · 文件资源管理服务
 *   维护目录映射、来源身份、访问权限、变更规则
 *
 *   Java UnionFS Engine
 *   三个系统共用同一套合并引擎
 *   - 路径解析与映射 | 同源目录去重
 *   - 重名冲突处理 | 读写直接转发
 *
 *   [none:info] jFUSE · Java 文件系统接口
 *
 *   Linux | libfuse3
 *   ||
 *   macOS | macFUSE
 *   ||
 *   Windows | WinFsp
 *
 *   [folder:good] 操作系统中的真实可访问挂载路径
 *   所有常规应用通过文件系统 API 访问
 *
 *   > 图注：显示在整个图的最下方
 *   ```
 *
 *   - 空行分隔的块 = 一层；层与层之间自上而下自动连箭头；
 *   - 节点首行 = 标题，可带前缀：[图标] / [图标:色调] / [none:色调]（只要底色）/
 *     [plain]（无边框的纯文字节点）；第二行 = 说明；其余行 = 内容行；
 *   - 同一层并排的节点之间写一行 `||`；
 *   - 内容行用 `|` 分成左右两格；全是「[图标] 短标签」时自动排成小方块；
 *   - 可选：`--> 标签` / `↓ 标签 ↓` 给下一支箭头加文字（箭头本身不需要写）；
 *     `> 文字` 是图注。
 *
 * ==================== 容错策略（宽容输入 / 严格输出）====================
 *
 * 设计原则是「最常见的写法就是默认写法」：线性流程只需写块、不需要任何装饰——
 * 模型漏写 `||` 只会退化成纵向排列（信息不丢），漏写箭头线没有影响。
 *   - 标题行里出现 ` A --> B --> C `：拆成纵向的几层（模型的 Mermaid 习惯）；
 *   - `---` / `***` 这类分隔线 = 空行；以要点符号开头的独立块接续上一层
 *     （模型把内容行另起了一段）；
 *   - 认不出的图标名不画图标；色调只可能是受控枚举；
 *   - 超限只截断并留痕（源码 20K 字符 / 12 层 / 每层 6 个节点）。
 * 只有「没有任何节点」才返回 null，由调用方回落普通代码块。
 *
 * ==================== 信任边界 ====================
 *
 * 与 item-list.ts 同一信任模型：模型文本只经宿主注入的 renderInline（markdown-it，
 * html:false）渲染；标签 / class / data-* 只来自固定枚举；内联 style 只含宿主算出的
 * 列数（整数）。层间的箭头 / 分叉线全部由宿主的静态 SVG 与 CSS 绘制。
 *
 * DOM 契约（chat-message-list.css 按此着色）：
 *   .component-block.component-flow-block > .flow-canvas
 *     ├─ .flow-row[data-cols]（grid，列数 = 该层节点数）
 *     │    └─ .flow-node[data-tone?][data-variant="boxed|plain"]
 *     │         （.flow-node-icon svg / .flow-node-title / .flow-node-desc /
 *     │           .flow-node-content：.flow-line > .flow-cell | .flow-tiles > .flow-tile）
 *     ├─ .flow-link（层间连接）：.flow-link-label? + .flow-link-row[data-cols] > .flow-arrow
 *     │    或 .flow-tree[data-cols]（一对多分叉线：stem / bar / drop）
 *     └─ .flow-notes > p（图注）
 */

import { escapeHtml } from '../html-escape';
import { t } from '@/utils/i18n/core';
import { buildComponentSaveAction } from './component-actions';
import {
  normalizeIconToken,
  renderItemIconSvg,
  resolveItemIcon,
  resolveItemTone,
  type ItemTone,
} from './item-list-icons';

// ==================== 资源上限（提示词不教上限；超限由此层兜底） ====================

/** 围栏源码上限（超出截断并留痕） */
const MAX_SOURCE_CHARS = 20_000;
/** 层数上限（超出丢弃并留痕） */
const MAX_ROWS = 12;
/** 单层节点数上限 */
const MAX_NODES_PER_ROW = 6;
/** 单个节点的内容行上限 */
const MAX_CONTENT_LINES = 12;
const MAX_TITLE_CHARS = 120;
const MAX_DESC_CHARS = 300;
const MAX_CELL_CHARS = 160;

// ==================== 类型 ====================

/** 单元格：可选行内图标 + 文本 */
export interface FlowCell {
  iconToken: string | null;
  toneToken: string;
  text: string;
}

export type FlowNodeVariant = 'boxed' | 'plain';

export interface FlowNode {
  /** null = 不画图标 */
  iconToken: string | null;
  /** '' = 未显式指定（图标只用自带色调，节点底色不染） */
  toneToken: string;
  variant: FlowNodeVariant;
  title: string;
  desc: string;
  /** 内容行；tiles 为 true 时各行都是单格短标签（自动排成小方块） */
  content: FlowCell[][];
  tiles: boolean;
}

export interface FlowRow {
  nodes: FlowNode[];
}

export interface ParsedFlow {
  rows: FlowRow[];
  /** links[i] = 第 i 层与第 i+1 层之间的箭头文字（'' = 无） */
  links: string[];
  notes: string[];
  truncated: boolean;
}

// ==================== 行级识别 ====================

/** 同一层并排的分隔线（规范写法 `||`，其余为兼容写法） */
const SIDE_BY_SIDE_RE = /^(?:\|\||\||\/\/|;;|\+\+|&&|&)$/;
/** 显式的分层线：与空行等价 */
const LAYER_RULE_RE = /^(?:-{3,}|\*{3,}|={3,}|·{3,})$/;
/** 两端都带箭头的标签行：`↓ 标签 ↓` */
const ARROW_BOTH_RE = /^(?:↓|→|⇒|<-{2,}|<-|-{2,}|={2,})\s+(.+?)\s+(?:↓|→|⇒|--?>|-{2,}|={2,})$/;
/** 单侧箭头行：`-->`、`->`、`↓`，其后是可选的箭头文字 */
const ARROW_LINE_RE = /^(?:<-{2,}|-{2,}>|={2,}>|=>|->|⇒|↓|→|⟶)\s*(.*)$/;
/** 图注行 */
const NOTE_RE = /^(?:>|note\s*[:：]|注\s*[:：])/i;
/** 内容行 / 标题行里的方括号前缀 */
const PREFIX_RE = /^\[([^[\]\n]{0,48})\][ \t]*(.*)$/;
/** 行首的要点符号（内容行可有可无） */
const BULLET_PREFIX_RE = /^[ \t]{0,3}[-*+•·][ \t]+/;

const PLAIN_KEYWORDS: ReadonlySet<string> = new Set(['plain', 'ghost', 'text', 'bare', 'flat']);

interface NodePrefix {
  iconToken: string | null;
  toneToken: string;
  plain: boolean;
}

/**
 * 解析标题 / 单元格前的方括号前缀。
 * 「[色调:图标]」的反写也认；整个 token 本身是色调词（[good]）时按「只要底色」处理。
 */
function parsePrefix(token: string): NodePrefix {
  const trimmed = token.trim();
  if (!trimmed) return { iconToken: null, toneToken: '', plain: false };

  const separator = trimmed.search(/[:|,]/);
  let left = separator >= 0 ? trimmed.slice(0, separator).trim() : trimmed;
  let right = separator >= 0 ? trimmed.slice(separator + 1).trim() : '';

  if (PLAIN_KEYWORDS.has(normalizeIconToken(left))) {
    return { iconToken: null, toneToken: right, plain: true };
  }

  // 反写修正：[good:shield] → 图标 shield、色调 good
  if (
    separator >= 0 &&
    resolveItemIcon(left).kind !== 'icon' &&
    resolveItemTone(left) &&
    resolveItemIcon(right).kind === 'icon'
  ) {
    [left, right] = [right, left];
  }

  const iconToken = resolveItemIcon(left).kind === 'icon' ? left : null;
  // 显式色调：分隔符右边；没有分隔符时整个 token 是色调词（且不是图标名）才算
  const toneToken = separator >= 0 ? right : iconToken === null ? (resolveItemTone(left) ?? '') : '';
  return { iconToken, toneToken, plain: false };
}

/** 标题 / 说明：剥掉模型习惯写上的 Markdown 标题标记 */
function stripHeadingMark(text: string): string {
  return text.trim().replace(/^#{1,6}[ \t]+/, '');
}

// ==================== 解析 ====================

interface RawNode {
  lines: string[];
}

/** 方括号前缀是否被识别（图标 / 色调 / plain 变体） */
function isRecognizedPrefix(token: string): boolean {
  const prefix = parsePrefix(token);
  return prefix.iconToken !== null || prefix.toneToken !== '' || prefix.plain;
}

/**
 * 方括号 token 是不是「图标名（可带 :色调）」的形状——模型确实想写图标，只是名字
 * 宿主画不出：这种前缀剥掉（标题照常显示、不画图标）。不是这个形状的方括号
 * （如「[可选] 备份后升级」）是正文的一部分，必须原样保留。
 */
function looksLikeIconSpec(token: string): boolean {
  const iconPart = token.split(/[:|,]/)[0].trim();
  return /^[a-z][a-z0-9_-]*$/i.test(iconPart) || /^\p{Extended_Pictographic}$/u.test(normalizeIconToken(iconPart));
}

/** 这一行是不是内容行（要点符号、分格符，或方括号前缀）——是则不能当说明 */
function isCellLine(text: string): boolean {
  if (BULLET_PREFIX_RE.test(text) || text.includes('|')) return true;
  const match = PREFIX_RE.exec(text);
  return match !== null && (isRecognizedPrefix(match[1]) || looksLikeIconSpec(match[1]));
}

/** 文本 → 内容行（每行 1~2 格；`|` 分格，首尾多余的 `|` 剥掉） */
function toContentLine(line: string): FlowCell[] {
  const stripped = line.trim().replace(BULLET_PREFIX_RE, '');
  const inner = stripped.replace(/^\|/, '').replace(/\|$/, '');
  const pipeAt = inner.indexOf('|');
  const parts = pipeAt >= 0 ? [inner.slice(0, pipeAt), inner.slice(pipeAt + 1)] : [inner];
  return parts.map(part => {
    const cell = part.trim();
    const match = PREFIX_RE.exec(cell);
    // 没被识别、也不是图标名形状的方括号（如「[可选] …」）：整个单元格按文字保留
    if (!match || (!isRecognizedPrefix(match[1]) && !looksLikeIconSpec(match[1]))) {
      return { iconToken: null, toneToken: '', text: cell.slice(0, MAX_CELL_CHARS) };
    }
    const prefix = parsePrefix(match[1]);
    return {
      iconToken: prefix.iconToken,
      toneToken: prefix.toneToken,
      text: match[2].trim().slice(0, MAX_CELL_CHARS),
    };
  });
}

/** 内容行全是「[图标] 短标签」→ 排成小方块 */
function isTileGrid(content: readonly FlowCell[][]): boolean {
  return (
    content.length >= 3 &&
    content.every(line => line.length === 1 && line[0].iconToken !== null && line[0].text.length > 0 && line[0].text.length <= 16)
  );
}

function toNode(raw: RawNode, markTruncated: () => void): FlowNode | null {
  const [first, ...rest] = raw.lines;
  const prefixMatch = PREFIX_RE.exec(first.trim());
  const candidate = prefixMatch ? parsePrefix(prefixMatch[1]) : null;
  const recognized =
    candidate !== null && (candidate.iconToken !== null || candidate.toneToken !== '' || candidate.plain);
  // 前缀没被识别、也不是图标名形状（如「[可选] 备份后升级」）：整行按标题处理，方括号文字不丢；
  // 是图标名形状但宿主画不出（[rocketship]）：剥掉前缀、不画图标
  const stripPrefix = prefixMatch !== null && (recognized || looksLikeIconSpec(prefixMatch[1]));
  const prefix = recognized ? candidate : null;
  let title = stripHeadingMark(stripPrefix && prefixMatch ? prefixMatch[2] : first);
  const body = rest.map(line => line.trim()).filter(line => line !== '');

  // 前缀后面没写标题（模型把标题写到了下一行）：下一行顶上
  if (title === '' && body.length > 0) title = stripHeadingMark(body.shift() ?? '');

  // 简写「标题 | 说明」：标题行里的竖线拆成标题与说明（说明写在同一行的常见写法）
  let desc = '';
  const pipeAt = title.indexOf('|');
  if (pipeAt > 0 && pipeAt < title.length - 1) {
    desc = title.slice(pipeAt + 1).trim();
    title = title.slice(0, pipeAt).trim();
  }

  // 第二行是说明，除非它已经是内容行，或说明已经随标题行给出
  if (desc === '' && body.length > 0 && !isCellLine(body[0])) {
    desc = body.shift() ?? '';
  }

  if (title.length > MAX_TITLE_CHARS) {
    title = `${title.slice(0, MAX_TITLE_CHARS)}…`;
    markTruncated();
  }
  if (desc.length > MAX_DESC_CHARS) {
    desc = `${desc.slice(0, MAX_DESC_CHARS)}…`;
    markTruncated();
  }
  if (body.length > MAX_CONTENT_LINES) {
    body.length = MAX_CONTENT_LINES;
    markTruncated();
  }
  if (title === '' && desc === '' && body.length === 0) return null;

  const content = body.map(toContentLine);
  return {
    iconToken: prefix?.iconToken ?? null,
    toneToken: prefix?.toneToken ?? '',
    variant: prefix?.plain ? 'plain' : 'boxed',
    title,
    desc,
    content,
    tiles: isTileGrid(content),
  };
}

/**
 * 解析 ```flow 围栏源码。纯函数、不抛出：任何输入都归一到 ParsedFlow。
 */
export function parseFlow(source: string): ParsedFlow {
  let text = String(source ?? '').replace(/\r\n?/g, '\n');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let truncated = text.length > MAX_SOURCE_CHARS;
  const lines = (truncated ? text.slice(0, MAX_SOURCE_CHARS) : text).split('\n');
  const markTruncated = (): void => {
    truncated = true;
  };

  const rows: RawNode[][] = [];
  const linkLabels = new Map<number, string>();
  const notes: string[] = [];
  let row: RawNode[] = [];
  let node: RawNode | null = null;

  const closeNode = (): void => {
    if (node && node.lines.length > 0) row.push(node);
    node = null;
  };
  const closeRow = (): void => {
    closeNode();
    if (row.length > 0) {
      rows.push(row);
      row = [];
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/[ \t]+$/, '');
    const trimmed = line.trim();

    if (trimmed === '' || LAYER_RULE_RE.test(trimmed)) {
      closeRow();
      continue;
    }

    if (NOTE_RE.test(trimmed)) {
      notes.push(trimmed.replace(NOTE_RE, '').trim());
      closeRow();
      continue;
    }

    if (SIDE_BY_SIDE_RE.test(trimmed)) {
      // 并排：当前节点收进本层，另起一个节点；本层还没有节点时这行没有意义
      if (node && node.lines.length > 0) {
        row.push(node);
        node = { lines: [] };
      }
      continue;
    }

    const both = ARROW_BOTH_RE.exec(trimmed);
    const single = both ? null : ARROW_LINE_RE.exec(trimmed);
    if (both || single) {
      closeRow();
      const label = (both ? both[1] : single?.[1] ?? '').trim();
      // 标签属于「刚结束的这一层 → 下一层」的箭头；图还没开始时的箭头行忽略
      if (label && rows.length > 0) linkLabels.set(rows.length - 1, label.slice(0, MAX_DESC_CHARS));
      continue;
    }

    const isBlockStart = !node || node.lines.length === 0;
    if (isBlockStart && row.length === 0) {
      // 以要点符号开头的独立块：接续上一层最后一个节点（模型把内容行另起了一段）
      if (rows.length > 0 && BULLET_PREFIX_RE.test(trimmed)) {
        rows[rows.length - 1][rows[rows.length - 1].length - 1]?.lines.push(line);
        continue;
      }
      // 标题行里的 ` A --> B --> C `：拆成纵向的几层
      const chained = trimmed.split(/\s+-->\s+/);
      if (chained.length > 1) {
        for (const part of chained) {
          if (part.trim() !== '') rows.push([{ lines: [part] }]);
        }
        continue;
      }
    }

    (node ??= { lines: [] }).lines.push(line);
  }
  closeRow();

  const parsedRows: FlowRow[] = [];
  for (const rawRow of rows.slice(0, MAX_ROWS)) {
    const nodes = rawRow
      .slice(0, MAX_NODES_PER_ROW)
      .map(rawNode => toNode(rawNode, markTruncated))
      .filter((item): item is FlowNode => item !== null);
    if (rawRow.length > MAX_NODES_PER_ROW) markTruncated();
    if (nodes.length > 0) parsedRows.push({ nodes });
  }
  if (rows.length > MAX_ROWS) markTruncated();

  return {
    rows: parsedRows,
    links: parsedRows.slice(0, -1).map((_, index) => linkLabels.get(index) ?? ''),
    notes,
    truncated,
  };
}

// ==================== HTML 构建 ====================

export interface FlowBuildDeps {
  /** 行内 Markdown → 可信 HTML（由 markdown-renderer 注入：链接加固与主渲染器同源） */
  renderInline: (text: string) => string;
}

/** 上层 1 个节点、下层 ≥ 3 个节点时用分叉线；其余逐列箭头 */
const TREE_MIN_CHILDREN = 3;

/** 向下的细箭头（Lucide arrow-down，静态 SVG） */
const DOWN_ARROW_SVG =
  '<svg class="flow-arrow" viewBox="0 0 24 24" width="14" height="16" fill="none" stroke="currentColor"' +
  ' stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>';

/** 色调 → 颜色类（中性不上类；类名只来自受控枚举） */
function toneClass(tone: ItemTone): string {
  return tone === 'neutral' ? '' : `tone-${tone}`;
}

/** 单元格前的行内图标（[图标] 短标签）；颜色 = 显式色调 > 图标自带色调 */
function cellIconHtml(iconToken: string | null, toneToken: string, className: string, size: number): string {
  if (iconToken === null) return '';
  const icon = resolveItemIcon(iconToken);
  if (icon.kind !== 'icon') return '';
  const tone = resolveItemTone(toneToken) ?? icon.tone;
  return `<span class="${className} ${toneClass(tone)}">${renderItemIconSvg(icon.svg, className, size)}</span>`;
}

function nodeHtml(node: FlowNode, inline: (text: string) => string): string {
  const parts: string[] = [];
  parts.push(cellIconHtml(node.iconToken, node.toneToken, 'flow-node-icon', 20));
  parts.push(`<div class="flow-node-title">${inline(node.title)}</div>`);
  if (node.desc !== '') parts.push(`<div class="flow-node-desc">${inline(node.desc)}</div>`);

  if (node.content.length > 0 && node.tiles) {
    const tiles = node.content.map(line => {
      const cell = line[0];
      return (
        `<span class="flow-tile">${cellIconHtml(cell.iconToken, cell.toneToken, 'flow-tile-icon', 16)}` +
        `<span class="flow-tile-label">${inline(cell.text)}</span></span>`
      );
    });
    parts.push(`<div class="flow-tiles">${tiles.join('')}</div>`);
  } else if (node.content.length > 0) {
    const lines = node.content.map(
      line =>
        `<div class="flow-line" data-cells="${line.length}">${line
          .map(cell => `<span class="flow-cell">${cellIconHtml(cell.iconToken, cell.toneToken, 'flow-cell-icon', 14)}${inline(cell.text)}</span>`)
          .join('')}</div>`,
    );
    parts.push(`<div class="flow-node-content">${lines.join('')}</div>`);
  }

  const tone = resolveItemTone(node.toneToken);
  // 节点底色只在色调被**显式**指定时才染：图标自带色调只给图标着色
  return (
    `<div class="flow-node${node.variant === 'plain' ? ' flow-node-plain' : ''}" data-variant="${node.variant}"` +
    (tone ? ` data-tone="${tone}"` : '') +
    `>${parts.join('')}</div>`
  );
}

/** 层间连接：逐列箭头（每列一支）或一对多分叉线；可带文字 */
function linkHtml(from: FlowRow, to: FlowRow, label: string, inline: (text: string) => string): string {
  const cols = to.nodes.length;
  const useTree = from.nodes.length === 1 && cols >= TREE_MIN_CHILDREN;

  if (useTree) {
    const drops = Array.from({ length: cols }, () => '<span class="flow-tree-drop"></span>').join('');
    return (
      `<div class="flow-link is-tree">` +
      (label ? `<div class="flow-link-label">${inline(label)}</div>` : '') +
      `<div class="flow-tree" data-cols="${cols}" aria-hidden="true">` +
      `<span class="flow-tree-stem"></span><span class="flow-tree-bar"></span>${drops}` +
      `</div></div>`
    );
  }

  // 单列 + 文字：↓ 文字 ↓ 同行（参考形态）
  if (cols === 1 && label) {
    return (
      `<div class="flow-link"><div class="flow-link-single">${DOWN_ARROW_SVG}` +
      `<span class="flow-link-label">${inline(label)}</span>${DOWN_ARROW_SVG}</div></div>`
    );
  }

  const arrows = Array.from({ length: cols }, () => DOWN_ARROW_SVG).join('');
  return (
    `<div class="flow-link">${label ? `<div class="flow-link-label">${inline(label)}</div>` : ''}` +
    `<div class="flow-link-row" data-cols="${cols}" aria-hidden="true">${arrows}</div></div>`
  );
}

/**
 * ```flow 围栏源码 → 可信 HTML。只有「没有任何节点」返回 null（调用方回落普通代码块）。
 */
export function buildFlowBlock(source: string, deps: FlowBuildDeps): string | null {
  const parsed = parseFlow(source);
  if (parsed.rows.length === 0) return null;

  const inline = (text: string): string => {
    try {
      const html = deps.renderInline(text);
      return typeof html === 'string' ? html : escapeHtml(text);
    } catch {
      return escapeHtml(text);
    }
  };

  const parts: string[] = [];
  parsed.rows.forEach((row, index) => {
    if (index > 0) parts.push(linkHtml(parsed.rows[index - 1], row, parsed.links[index - 1] ?? '', inline));
    parts.push(`<div class="flow-row" data-cols="${row.nodes.length}">${row.nodes.map(node => nodeHtml(node, inline)).join('')}</div>`);
  });

  const noteParts = parsed.notes
    .filter(note => note !== '')
    .map(note => `<p>${inline(note)}</p>`);
  if (parsed.truncated) {
    noteParts.push(`<p>${escapeHtml(t('sidepanel.chat.componentItemsTruncated'))}</p>`);
  }

  return (
    `<div class="component-block component-flow-block">` +
    buildComponentSaveAction() +
    `<div class="flow-canvas">${parts.join('')}` +
    (noteParts.length > 0 ? `<div class="flow-notes">${noteParts.join('')}</div>` : '') +
    `</div></div>\n`
  );
}
