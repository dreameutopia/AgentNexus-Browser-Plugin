/**
 * 条目组（```steps / ```cards 原生围栏）解析 + 可信 HTML 构建
 *
 * ==================== 语法（模型侧；教学文案见 rich-output-prompt.ts）====================
 *
 *   ```steps numbered
 *   [check] 标题写在这里
 *   说明写在标题下一行，空行分段。
 *   - 以「- 」开头的行是要点
 *       缩进 4 个空格的行是代码
 *
 *   [shield:neutral] 第二条的标题
 *   说明。
 *   ```
 *
 *   - 条目首行：`[图标] 标题`；图标可带色调 `[图标:色调]`；`[none]` = 不要图标；
 *     声明了整组默认图标（icon=…）时方括号里可以留空（`[] 标题`）；
 *   - 条目体（均可选）：说明段落 / `- ` 要点行 / 缩进 ≥4 空格或 1 个 Tab 的代码行；
 *   - 可选参数（围栏 info string 里语言名之后，也可写在围栏首行）：
 *     numbered / icon=图标名（整组默认）/ tone=色调（整组默认）/ start=起始序号。
 *
 * ==================== 容错策略（宽容输入 / 严格输出）====================
 *
 * 本模块没有「解析失败」这一种结果：任何输入都有确定归宿，信息不丢——
 *   - 条目切分模式按证据自动判定：规范写法每个条目以 `[图标] 标题` 开头（条目体
 *     可多段）；模型整体没写方括号时按空行分段、每段一条（见 parseItemList）；
 *   - 首个条目之前的行 → 导语（原样保留，不丢弃）；
 *   - 认不出的图标名 → 中性圆点占位；认不出的参数 → 忽略；
 *   - 超限只截断并留痕（源码 20K 字符 / 50 条），不整段降级。
 * 只有「围栏里没有任何可见内容」才返回 null，由调用方回落普通代码块。
 *
 * ==================== 信任边界 ====================
 *
 * 与 component-blocks.ts 同一信任模型：模型文本只经两条路径进入产物——
 *   1. 行内 Markdown（标题 / 说明 / 要点）：由宿主注入的 renderInline（markdown-it，
 *      html:false + 链接协议校验）渲染，原始 HTML 一律转义；
 *   2. 代码：renderCode（宿主的代码块构建器）或全量 escapeHtml。
 * 标签 / class / data-* 只来自固定枚举（色调 5 值、布局 2 值）；唯一的 style
 * 属性是宿主按「图标槽 + 序号槽」算出的列宽常量，不含任何模型字符串。
 *
 * DOM 契约（chat-message-list.css 按此着色）：
 *   .component-block.component-items-block[data-layout="plain|card"][data-tone?]
 *     ├─ .component-block-actions（保存按钮；plain 布局悬停时才显现）
 *     ├─ .items-lead > p（可选：首个条目之前的导语）
 *     ├─ ol.items-list / ul.items-list > li.items-item(.has-gutter)[data-tone?]
 *     │    ├─ .items-gutter（aria-hidden：.items-icon svg / .items-num「N.」）
 *     │    └─ .items-body（.items-title + .items-desc[p / ul.items-points / 代码块]）
 *     └─ .items-note（可选：超限留痕）
 */

import { escapeHtml } from '../html-escape';
import { t } from '@/utils/i18n/core';
import { buildComponentSaveAction } from './component-actions';
import {
  normalizeIconToken,
  resolveItemIcon,
  resolveItemTone,
  renderItemIconSvg,
  type ItemTone,
} from './item-list-icons';

// ==================== 资源上限（提示词不教上限；超限由此层兜底） ====================

/** 围栏源码上限（超出截断并留痕；条目组是排版组件，20K 远超一屏可读量） */
const MAX_SOURCE_CHARS = 20_000;
/** 条目数上限（超出丢弃并留痕「还有 N 条」） */
const MAX_ITEMS = 50;
/** 单条标题上限 */
const MAX_TITLE_CHARS = 200;
/** 说明段落单行上限 */
const MAX_TEXT_CHARS = 2_000;
/** 要点单条上限 */
const MAX_POINT_CHARS = 500;
/** 单个代码块上限 */
const MAX_CODE_CHARS = 4_000;
/** 单条条目的内容块上限（段落 / 要点组 / 代码块合计） */
const MAX_BLOCKS_PER_ITEM = 24;
/** 单段最多行数 / 单组最多要点数 */
const MAX_LINES_PER_PARAGRAPH = 12;
const MAX_POINTS_PER_GROUP = 30;
/** 起始序号上限 */
const MAX_START = 999;

// ==================== 类型 ====================

/** 承载外观：plain = 无边框正文排版（steps）；card = 卡片容器 + 分隔线（cards） */
export type ItemListLayout = 'plain' | 'card';

export interface ItemListOptions {
  /** 是否显示自动序号 */
  numbered: boolean;
  /** 首个序号 */
  start: number;
  /** 整组默认图标 token：undefined = 未声明（条目缺省时无图标） */
  defaultIcon: string | undefined;
  /** 整组默认色调：null = 未声明（取图标自带色调） */
  defaultTone: ItemTone | null;
}

/** 条目体里的一个内容块 */
type ItemBlock =
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'points'; points: string[] }
  | { kind: 'code'; lang: string; code: string };

export interface ParsedItem {
  /** null = 未写图标（回落整组默认图标） */
  iconToken: string | null;
  /** '' = 未写色调 */
  toneToken: string;
  title: string;
  blocks: ItemBlock[];
}

/** 解析中间态：条目首行已识别、条目体还是原始行（尚未切内容块） */
interface RawItem {
  iconToken: string | null;
  toneToken: string;
  title: string;
  lines: string[];
}

export interface ParsedItemList {
  /** 导语行（含空行，渲染时按空行分段） */
  lead: string[];
  items: ParsedItem[];
  options: ItemListOptions;
  /** 源码 / 内容块被截断（渲染时留痕） */
  truncated: boolean;
  /** 超出条目上限而被丢弃的条数 */
  hiddenCount: number;
}

const DEFAULT_OPTIONS: ItemListOptions = {
  numbered: false,
  start: 1,
  defaultIcon: undefined,
  defaultTone: null,
};

// ==================== 行级识别 ====================

/** 条目首行：`[图标]` + 可选标题（最多 3 个空格缩进，与 CommonMark 容忍度一致；括号可为空 = 不指定图标） */
const MARKER_RE = /^[ \t]{0,3}\[([^[\]\n]{0,48})\](?:[ \t]+(.*))?$/;
/**
 * 方括号内容必须是「图标 token 形状」：ASCII 词（可带 :色调）或单个 emoji。
 * 这道形状闸门挡住的是说明文字里常见的方括号行——中文词（`[注意] 请先备份`）、
 * 纯数字脚注（`[1] 参考资料`）、带空格的引用（`[see docs]`）都不会被误判成条目首行。
 */
const ASCII_ICON_TOKEN_RE = /^[a-z][a-z0-9_-]*(?:[:|,][a-z0-9_-]+)?$/i;
const EMOJI_ICON_TOKEN_RE = /^\p{Extended_Pictographic}$/u;

/** 代码行：缩进 ≥4 个空格，或以 Tab 开头 */
const CODE_LINE_RE = /^(?: {4}|\t)(.*)$/;
/**
 * 要点行：`- ` / `* ` / `+ ` 后必须有空格（避免把 `*斜体*开头`、`-5 度` 当成要点）；
 * `•` `·` 等圆点符号在中文里常不带空格，允许直接跟非 ASCII 字符。
 */
const BULLET_LINE_RE = /^[ \t]{0,3}(?:[-*+][ \t]+(.*)|[•·▪](?:[ \t]+(?=\S)|(?=\P{ASCII}))(.*))$/u;
/** 标题标记（模型偶尔把 Markdown 标题写进条目 / 导语：行内渲染不认 #，这里剥掉） */
const HEADING_PREFIX_RE = /^#{1,6}[ \t]+/;

interface MarkerMatch {
  iconToken: string | null;
  toneToken: string;
  title: string;
}

function matchMarker(line: string): MarkerMatch | null {
  const match = MARKER_RE.exec(line);
  if (!match) return null;
  const bracket = match[1].trim();
  const separator = bracket.search(/[:|,]/);
  const iconPart = separator >= 0 ? bracket.slice(0, separator).trim() : bracket;
  const tonePart = separator >= 0 ? bracket.slice(separator + 1).trim() : '';
  // ASCII 词按原文判形状（不允许空格：`[see docs]` 不算条目首行）；emoji 先归一
  // 再判——带变体选择符的 emoji 是两个码点，归一后才是单个字符
  const shapeOk =
    iconPart === '' || ASCII_ICON_TOKEN_RE.test(iconPart) || EMOJI_ICON_TOKEN_RE.test(normalizeIconToken(iconPart));
  if (!shapeOk) return null;
  const title = (match[2] ?? '').trim().replace(HEADING_PREFIX_RE, '');
  return { iconToken: iconPart === '' ? null : iconPart, toneToken: tonePart, title };
}

// ==================== 可选参数 ====================

const FALSE_VALUE_RE = /^(?:0|false|no|off|none)$/i;
/** 参数 token 形状（用于识别「被写进围栏首行」的参数行） */
const OPTION_TOKEN_RE =
  /^(?:(?:numbered|ordered|numbers)(?:=(?:[01]|true|false|yes|no|on|off))?|(?:icon|icons|tone|color|colour|start|from)=\S{1,40})$/i;

function isOptionsLine(line: string): boolean {
  return line
    .trim()
    .split(/\s+/)
    .every(token => OPTION_TOKEN_RE.test(token.replace(/^[,;"'`]+|[,;"'`]+$/g, '')));
}

/**
 * 参数串 → 选项（info string 语言名之后的部分，或围栏首行）。
 * 认不出的 token 一律忽略；取值非法时保持缺省。
 */
function parseOptionTokens(text: string): Partial<ItemListOptions> {
  const result: Partial<ItemListOptions> = {};
  for (const raw of (text ?? '').split(/\s+/)) {
    const token = raw.replace(/^[,;"'`]+|[,;"'`]+$/g, '');
    if (!token) continue;
    const equalAt = token.indexOf('=');
    const key = (equalAt >= 0 ? token.slice(0, equalAt) : token).toLowerCase();
    const value = equalAt >= 0 ? token.slice(equalAt + 1).trim() : '';
    switch (key) {
      case 'numbered':
      case 'ordered':
      case 'numbers':
        result.numbered = !FALSE_VALUE_RE.test(value);
        break;
      case 'icon':
      case 'icons':
        result.defaultIcon = value === '' ? undefined : value;
        break;
      case 'tone':
      case 'color':
      case 'colour': {
        const tone = resolveItemTone(value);
        if (tone) result.defaultTone = tone;
        break;
      }
      case 'start':
      case 'from': {
        const parsed = Number.parseInt(value, 10);
        if (Number.isFinite(parsed)) result.start = Math.min(Math.max(parsed, 0), MAX_START);
        break;
      }
      default:
        break;
    }
  }
  return result;
}

// ==================== 条目体 → 内容块 ====================

/** 代码块首尾若包了一层围栏（模型习惯性地给缩进代码再加 ```），剥掉并取语言名 */
const CODE_FENCE_OPEN_RE = /^(`{3,}|~{3,})([\w+#.-]{0,30})$/;

function codeBlocksOf(lines: string[], markTruncated: () => void): ItemBlock[] {
  let lang = '';
  let body = lines;
  if (lines.length >= 2) {
    const open = CODE_FENCE_OPEN_RE.exec(lines[0].trim());
    const last = lines[lines.length - 1].trim();
    if (open && last[0] === open[1][0] && /^([`~]{3,})$/.test(last) && last.length >= open[1].length) {
      lang = open[2].toLowerCase();
      body = lines.slice(1, -1);
    }
  }
  let code = body.join('\n');
  if (code.length > MAX_CODE_CHARS) {
    code = `${code.slice(0, MAX_CODE_CHARS)}…`;
    markTruncated();
  }
  return [{ kind: 'code', lang, code }];
}

/** 代码块内部的空行：其后第一条非空行仍是缩进代码时，空行属于代码（代码里的空行很常见） */
function blankBelongsToCode(lines: readonly string[], index: number): boolean {
  for (let i = index + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    return CODE_LINE_RE.test(line);
  }
  return false;
}

/** 超长行截断并补省略号（截断必须留痕：静默截断会让读者以为原文到此为止） */
function clampLine(line: string, max: number, markTruncated: () => void): string {
  if (line.length <= max) return line;
  markTruncated();
  return `${line.slice(0, max)}…`;
}

/** 条目的原始行 → 有序内容块（段落 / 要点组 / 代码块），顺序与源码一致 */
function toBlocks(lines: readonly string[], markTruncated: () => void): ItemBlock[] {
  const blocks: ItemBlock[] = [];
  let paragraph: string[] | null = null;
  let points: string[] | null = null;
  let code: string[] | null = null;

  const flushParagraph = (): void => {
    if (!paragraph) return;
    blocks.push({ kind: 'paragraph', lines: paragraph });
    paragraph = null;
  };
  const flushPoints = (): void => {
    if (!points) return;
    blocks.push({ kind: 'points', points });
    points = null;
  };
  const flushCode = (): void => {
    if (!code) return;
    blocks.push(...codeBlocksOf(code, markTruncated));
    code = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.trim() === '') {
      if (code && blankBelongsToCode(lines, i)) {
        code.push('');
        continue;
      }
      flushParagraph();
      flushPoints();
      flushCode();
      continue;
    }

    const codeMatch = CODE_LINE_RE.exec(line);
    if (codeMatch) {
      flushParagraph();
      flushPoints();
      (code ??= []).push(codeMatch[1]);
      continue;
    }

    const bulletMatch = BULLET_LINE_RE.exec(line);
    if (bulletMatch) {
      flushParagraph();
      flushCode();
      if (points && points.length >= MAX_POINTS_PER_GROUP) {
        markTruncated();
        continue;
      }
      // 两个分支各带一个捕获组：命中哪个分支，文本就在哪一组
      const pointText = bulletMatch[1] ?? bulletMatch[2] ?? '';
      (points ??= []).push(clampLine(pointText.trim(), MAX_POINT_CHARS, markTruncated));
      continue;
    }

    flushPoints();
    flushCode();
    if (paragraph && paragraph.length >= MAX_LINES_PER_PARAGRAPH) {
      markTruncated();
      continue;
    }
    (paragraph ??= []).push(clampLine(line.trim(), MAX_TEXT_CHARS, markTruncated));
  }
  flushParagraph();
  flushPoints();
  flushCode();

  if (blocks.length > MAX_BLOCKS_PER_ITEM) {
    markTruncated();
    blocks.length = MAX_BLOCKS_PER_ITEM;
  }
  return blocks;
}

/** 行 → 段落（空行分段；段内连续行保留为多行，不做任何改写） */
function splitByBlankLines(lines: readonly string[]): string[][] {
  const groups: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.trim() === '') {
      if (current.length > 0) groups.push(current);
      current = [];
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** 行 → 段落（空行分段；段内连续行保留为多行；剥首尾空白与 Markdown 标题标记——供导语渲染用） */
function toParagraphs(lines: readonly string[]): string[][] {
  return splitByBlankLines(lines).map(group => group.map(line => line.trim().replace(HEADING_PREFIX_RE, '')));
}

/** 以要点 / 代码开头的行为「续行」：段落模式下空行之后出现它们，仍属于上一条 */
function isContinuationLine(line: string): boolean {
  return CODE_LINE_RE.test(line) || BULLET_LINE_RE.test(line);
}

/** 无方括号的段落 → 条目（首行当标题，其余行是条目体） */
function unmarkedItemOf(group: readonly string[]): RawItem {
  return {
    iconToken: null,
    toneToken: '',
    title: (group[0] ?? '').trim().replace(HEADING_PREFIX_RE, ''),
    lines: group.slice(1),
  };
}

// ==================== 解析 ====================

/**
 * 解析条目组围栏源码。纯函数、不抛出：任何输入都归一到 ParsedItemList。
 *
 * 两种条目切分模式，按证据自动判定（模型不必声明）：
 *   - 标记模式（规范写法）：每个条目以 `[图标] 标题` 开头，条目体可以多段；
 *   - 段落模式（宽容写法）：空行分隔的每一段是一条（首行是标题）——用于模型
 *     整体没写方括号的情形。判据：首个条目首行之前已经有 ≥2 个空行分隔的段落
 *     （导语不会有两段，它们只能是没写方括号的条目），或整段没有任何条目首行。
 *     一旦判定，整个围栏都按段落模式走——所以「前面几条没写方括号、中间夹一条
 *     [none]」这种混写也能切对。
 * @param info 围栏 info string 里语言名之后的部分（可选参数）
 */
export function parseItemList(source: string, info = ''): ParsedItemList {
  let text = String(source ?? '').replace(/\r\n?/g, '\n');
  // 去 BOM：用码点判断而不是写字面量（BOM 在源码里不可见，字面量极易被破坏）
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let truncated = text.length > MAX_SOURCE_CHARS;
  const lines = (truncated ? text.slice(0, MAX_SOURCE_CHARS) : text).split('\n');
  const markTruncated = (): void => {
    truncated = true;
  };

  const options: ItemListOptions = { ...DEFAULT_OPTIONS, ...parseOptionTokens(info) };
  const lead: string[] = [];
  const items: RawItem[] = [];
  let current: RawItem | null = null;
  /** 超出条目上限后的内容进入「丢弃区」：不再归属任何条目 */
  let dropping = false;
  let hiddenCount = 0;
  /** 导语里的首个非空行若只由参数 token 组成，视为「被写进围栏的参数行」 */
  let firstLineChecked = false;
  let paragraphMode = false;
  /** 段落模式下：条目内遇到过空行，下一条非续行的文本行另起一条 */
  let pendingBreak = false;
  let modeDecided = false;

  /**
   * 登记一个新条目；超限时转入丢弃区并计数，返回 null。
   * 注意它不直接给 current 赋值——控制流分析不跟踪闭包里的赋值，循环体里
   * 必须显式 `current = openItem(…)`，否则 `if (current)` 会被推成 never。
   */
  const openItem = (item: RawItem): RawItem | null => {
    if (items.length >= MAX_ITEMS) {
      hiddenCount++;
      dropping = true;
      return null;
    }
    dropping = false;
    pendingBreak = false;
    items.push(item);
    return item;
  };

  /**
   * 判定切分模式（在见到首个条目首行时，或扫到末尾仍没有条目首行时各至多一次）。
   * 段落模式下，已收集的导语段落整体转成条目。
   */
  const decideMode = (atEnd: boolean): void => {
    if (modeDecided) return;
    modeDecided = true;
    const groups = splitByBlankLines(lead);
    paragraphMode = groups.length >= (atEnd ? 1 : 2);
    if (!paragraphMode) return;
    for (const group of groups) {
      // 以要点 / 代码开头的段落接续上一条，不另起一条
      if (items.length > 0 && isContinuationLine(group[0])) {
        items[items.length - 1].lines.push('', ...group);
        continue;
      }
      openItem(unmarkedItemOf(group));
    }
    lead.length = 0;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/[ \t]+$/, '');
    const marker = matchMarker(line);
    if (marker) {
      decideMode(false);
      current = openItem({ iconToken: marker.iconToken, toneToken: marker.toneToken, title: marker.title, lines: [] });
      continue;
    }

    if (current) {
      if (line.trim() === '') {
        // 空行照常进条目体（代码块内部的空行靠它识别）；段落模式下同时记一个「可另起」
        current.lines.push('');
        if (paragraphMode) pendingBreak = true;
        continue;
      }
      if (paragraphMode && pendingBreak && !isContinuationLine(line)) {
        current = openItem(unmarkedItemOf([line]));
        continue;
      }
      pendingBreak = false;
      current.lines.push(line);
      continue;
    }
    if (dropping) continue;

    // 首个条目之前：导语（或参数行）
    if (!firstLineChecked && line.trim() !== '') {
      firstLineChecked = true;
      if (isOptionsLine(line)) {
        Object.assign(options, parseOptionTokens(line));
        continue;
      }
    }
    lead.push(line);
  }
  decideMode(true);

  const parsedItems: ParsedItem[] = [];
  for (const item of items) {
    const title = clampLine(item.title, MAX_TITLE_CHARS, markTruncated);
    const blocks = toBlocks(item.lines, markTruncated);
    parsedItems.push({ iconToken: item.iconToken, toneToken: item.toneToken, title, blocks });
  }

  return {
    lead,
    items: parsedItems,
    options,
    truncated,
    hiddenCount,
  };
}

// ==================== HTML 构建 ====================

export interface ItemListBuildDeps {
  layout: ItemListLayout;
  /** 围栏 info string 里语言名之后的部分（可选参数） */
  info?: string;
  /** 行内 Markdown → 可信 HTML（由 markdown-renderer 注入：链接加固与主渲染器同源） */
  renderInline: (text: string) => string;
  /** 代码块 → 可信 HTML（可选；缺省用条目组自带的全量转义 pre） */
  renderCode?: (lang: string, code: string) => string;
}

const NO_ICON = { kind: 'none', svg: '', tone: 'neutral' } as const;

/** 图标槽宽（px）：与 .items-icon 的 18px 视窗 + 描边留白对齐 */
const ICON_SLOT_PX = 18;
/** 图标与序号之间的间距（px；与 .items-gutter 的 gap 对齐） */
const NUMBER_GAP_PX = 8;

/**
 * 序号槽宽（em，根字号基准）：按最大序号的位数给足，两位数 / 三位数不挤。
 * 实测系统字体 600 字重下「N.」的宽度 ≈ 0.24em + 0.555em × 位数（等宽数字），
 * 这里再留 0.1em 余量——槽太宽会让「1.」到标题的间距明显大于图标到序号的间距。
 */
function numberSlotEm(digits: number): string {
  if (digits <= 1) return '0.9';
  if (digits === 2) return '1.45';
  return (0.34 + 0.555 * digits).toFixed(2);
}

/**
 * 条目组围栏源码 → 可信 HTML。
 * 只有「没有任何可见条目」返回 null（调用方回落普通代码块）。
 */
export function buildItemListBlock(source: string, deps: ItemListBuildDeps): string | null {
  // 布局是宿主传入的枚举；仍收敛一次，保证 data-* 只可能是两个受控值之一
  const layout: ItemListLayout = deps.layout === 'card' ? 'card' : 'plain';
  const parsed = parseItemList(source, deps.info);
  const { options } = parsed;

  const inline = (text: string): string => {
    try {
      const html = deps.renderInline(text);
      return typeof html === 'string' ? html : escapeHtml(text);
    } catch {
      return escapeHtml(text);
    }
  };
  const codeBlock = (lang: string, code: string): string => {
    if (!deps.renderCode) return `<pre class="items-code"><code>${escapeHtml(code)}</code></pre>`;
    try {
      const html = deps.renderCode(lang, code);
      return typeof html === 'string' ? html : `<pre class="items-code"><code>${escapeHtml(code)}</code></pre>`;
    } catch {
      return `<pre class="items-code"><code>${escapeHtml(code)}</code></pre>`;
    }
  };

  // 整组默认图标：未声明 = 无；声明了但认不出 = 中性圆点（与单条规则一致）
  const groupIcon = options.defaultIcon === undefined ? NO_ICON : resolveItemIcon(options.defaultIcon);

  // 条目 → 图标 / 色调；空条目（无标题也无内容）剔除，序号在剔除后连续编排
  const entries = parsed.items
    .map(item => {
      const icon = item.iconToken === null ? groupIcon : resolveItemIcon(item.iconToken);
      const tone = resolveItemTone(item.toneToken) ?? options.defaultTone ?? icon.tone;
      return { item, icon, tone };
    })
    .filter(({ item }) => item.title !== '' || item.blocks.length > 0);
  if (entries.length === 0) return null;

  const numbered = options.numbered;
  const hasIcon = entries.some(({ icon }) => icon.kind !== 'none');
  const hasGutter = hasIcon || numbered;

  // 图标槽 + 序号槽的列宽：整组统一，条目的标题 / 说明左缘因此对齐
  let gutter = '';
  if (hasGutter) {
    const parts: string[] = [];
    if (hasIcon) {
      parts.push(`${ICON_SLOT_PX}px`);
      if (numbered) parts.push(`${NUMBER_GAP_PX}px`);
    }
    if (numbered) parts.push(`${numberSlotEm(String(options.start + entries.length - 1).length)}em`);
    gutter = parts.length > 1 ? `calc(${parts.join(' + ')})` : parts[0];
  }

  const itemsHtml = entries.map(({ item, icon, tone }, index) => {
    const gutterParts: string[] = [];
    if (hasIcon) {
      if (icon.kind === 'icon') {
        gutterParts.push(renderItemIconSvg(icon.svg));
      } else {
        // fallback = 认不出的图标名 → 中性圆点；none = 该条不画图标但保留槽位对齐
        const modifier = icon.kind === 'fallback' ? 'items-icon-fallback' : 'items-icon-empty';
        gutterParts.push(`<span class="items-icon ${modifier}" aria-hidden="true"></span>`);
      }
    }
    if (numbered) {
      gutterParts.push(`<span class="items-num">${escapeHtml(String(options.start + index))}.</span>`);
    }

    const body: string[] = [];
    if (item.title !== '') {
      body.push(`<div class="items-title">${inline(item.title)}</div>`);
    }
    const desc: string[] = [];
    for (const block of item.blocks) {
      if (block.kind === 'paragraph') {
        desc.push(`<p>${block.lines.map(inline).join('<br>')}</p>`);
      } else if (block.kind === 'points') {
        desc.push(`<ul class="items-points">${block.points.map(point => `<li>${inline(point)}</li>`).join('')}</ul>`);
      } else {
        desc.push(codeBlock(block.lang, block.code));
      }
    }
    if (desc.length > 0) body.push(`<div class="items-desc">${desc.join('')}</div>`);

    return (
      `<li class="items-item${hasGutter ? ' has-gutter' : ''}"${tone !== 'neutral' ? ` data-tone="${tone}"` : ''}>` +
      (hasGutter ? `<span class="items-gutter" aria-hidden="true">${gutterParts.join('')}</span>` : '') +
      `<div class="items-body">${body.join('')}</div>` +
      `</li>`
    );
  });

  const leadHtml = toParagraphs(parsed.lead)
    .map(paragraph => `<p>${paragraph.map(inline).join('<br>')}</p>`)
    .join('');

  const notes: string[] = [];
  if (parsed.hiddenCount > 0) {
    notes.push(escapeHtml(t('sidepanel.chat.componentItemsMore', { count: parsed.hiddenCount })));
  }
  if (parsed.truncated) {
    notes.push(escapeHtml(t('sidepanel.chat.componentItemsTruncated')));
  }

  // 整组色调（显式声明且非中性）落到根节点：卡片描边 / 正文左缘按色调着色
  const rootTone = options.defaultTone && options.defaultTone !== 'neutral' ? options.defaultTone : '';

  return (
    `<div class="component-block component-items-block" data-layout="${layout}"` +
    (rootTone ? ` data-tone="${rootTone}"` : '') +
    (gutter ? ` style="--items-gutter:${gutter}"` : '') +
    `>` +
    buildComponentSaveAction() +
    (leadHtml ? `<div class="items-lead">${leadHtml}</div>` : '') +
    `<${numbered ? 'ol' : 'ul'} class="items-list"${numbered && options.start !== 1 ? ` start="${options.start}"` : ''}>` +
    itemsHtml.join('') +
    `</${numbered ? 'ol' : 'ul'}>` +
    (notes.length > 0 ? `<div class="items-note">${notes.join(' ')}</div>` : '') +
    `</div>\n`
  );
}
