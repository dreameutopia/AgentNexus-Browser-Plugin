/**
 * 同步信封组件构建器（stat / bars / table / timeline / tree / insight）+ diff 围栏构建器
 *
 * 与 stat-card.ts 同一信任模型：模型内容在本模块只经历
 * 「envelope 归一化（envelope.ts）→ 受控模板拼装 + 全量 escapeHtml」
 * 一条路径，产物是纯可信 HTML（没有任何模型字符串进入标签 / 属性 /
 * class 位置——class 一律来自固定枚举），因此可在扩展页内同步渲染。
 * 构建失败返回 null，调用方（markdown-renderer fence 规则）回落为普通
 * 代码块展示源码，信息不丢。
 *
 * DOM 契约（chat-message-list.css 按此着色）：
 *   .component-block .component-block-title         — 通用容器 + 标题
 *   .component-block .component-block-source        — 组件级来源脚注（信封 source）
 *   .component-table-block table.component-data-table — thead/tbody；数值列 .num；
 *     状态单元格 .st-good/.st-warn/.st-bad/.st-doing（关键词命中才加）
 *   .component-timeline-block .tl-item(.done/.active/.todo/.fail) — 节点 + 主文 + 元信息
 *   .component-tree-block .tree-row[data-depth]     — 缩进层级（padding 由宿主计算）
 *   .component-insight-block .ins-item(.ins-claim/.ins-evidence/.ins-source)
 *     .ins-conf.lv-high/.lv-mid/.lv-low/.lv-unknown — 置信度徽标
 *   .component-bars-block .bar-row[data-tone] — 指标条：.bar-head(.bar-label + .bar-note)
 *     + .bar-track > .bar-fill（宽度由宿主按 数值 / 满格 计算）
 *   .diff-block .diff-line.add/.del/.meta           — unified diff 行级着色
 * 条目组（```steps / ```cards）的构建器在 item-list.ts，同属这一信任模型。
 */

import { escapeHtml } from '../html-escape';
import { TREND_ARROW_SVG } from '../stat-card';
import { t } from '@/utils/i18n/core';
import { coerceNumber, type NormalizedEnvelope, type RichCell } from './envelope';
import { resolveItemTone, type ItemTone } from './item-list-icons';
import { buildComponentSaveAction, buildComponentSaveActionInline } from './component-actions';

/** 兼容导出：按钮标记的单一事实源在 component-actions.ts（此处仅转出） */
export { buildComponentSaveAction, buildComponentSaveActionInline };
/** stat 组件行数上限（与 legacy stat-card zod 契约一致；超限改判为 table 渲染） */
const STAT_MAX_ROWS = 6;
/** insight 组件行数上限（超过 = 建模错误，应改用 table；超限降级源码） */
const INSIGHT_MAX_ROWS = 12;
/** tree 路径层级上限（更深按 10 层截断显示，防病态深路径撑爆） */
const TREE_MAX_DEPTH = 10;
/** diff 源码上限 */
const DIFF_MAX_CHARS = 60_000;
const DIFF_MAX_LINES = 1_500;

// ==================== 状态关键词（class 枚举的唯一入口，模型文本永不进 class） ====================

interface StatusStyle {
  cls: string;
  pattern: RegExp;
}

/** 命中顺序即优先级：bad > warn > doing > good（「修复失败」含「修复」不误判） */
const STATUS_STYLES: readonly StatusStyle[] = [
  { cls: 'st-bad', pattern: /失败|错误|异常|超标|离线|崩溃|fail|error|critical|fatal/i },
  { cls: 'st-warn', pattern: /待优化|警告|注意|降级|偏慢|warn|degraded|slow/i },
  { cls: 'st-doing', pattern: /进行中|处理中|加载中|运行中|排队|loading|running|pending|active|in\s*progress/i },
  { cls: 'st-good', pattern: /完成|通过|良好|成功|在线|达标|已修复|✓|✔|done|pass(?:ed)?|success|ok|online|healthy/i },
];

/** 单元格文本的状态样式类（未命中返回空串） */
function statusClassOf(value: RichCell): string {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > 30) return '';
  for (const style of STATUS_STYLES) {
    if (style.pattern.test(text)) return style.cls;
  }
  return '';
}

/** 单元格文本化（null → 占位破折号，避免空 td 塌陷；表格展示位专用） */
function cellDisplay(value: RichCell): string {
  if (value === null) return '—';
  return String(value);
}

/** 单元格纯文本（null → 空串；主文 / 路径 / 元信息判断位专用，不吃占位符） */
function plainText(value: RichCell): string {
  if (value === null) return '';
  return String(value).trim();
}

// ==================== 通用容器 ====================

/**
 * 组件级来源脚注（信封 source 字段）。
 *
 * 「敏感数据必须附来源」是提示词层的纪律，这里是它的落地形态：模型给出
 * 这块数据的出处，宿主在组件下方一行小字展示。模型未提供 source 时不渲染
 * 任何占位——脚注必须对应真实出处，不能出现「来源：无」这种噪音。
 */
function sourceFootnote(source: string): string {
  if (!source) return '';
  return `<div class="component-block-source">${escapeHtml(t('sidepanel.chat.componentSourceLabel'))}${escapeHtml(source)}</div>`;
}

/**
 * 头部动作条（同步组件：stat / table / timeline / tree / insight / bars，以及
 * 条目组 steps / cards、流程图 flow——见 item-list.ts / flow-diagram.ts）。
 *
 * 富组件的头部动作只有一个「保存」：把当前组件导出为高清 PNG（委托见
 * component-image-save.ts）。标记由 component-actions.ts 统一产出——按钮本体
 * （图标 + 文字标签）与两种容器形态（悬浮标 / 行内）都在那里。
 */

function wrapBlock(extraClass: string, title: string, inner: string, source = ''): string {
  return (
    `<div class="component-block ${extraClass}">` +
    buildComponentSaveAction() +
    (title ? `<div class="component-block-title">${escapeHtml(title)}</div>` : '') +
    sourceFootnote(source) +
    inner +
    `</div>\n`
  );
}

// ==================== stat（信封 → 复用统计卡 DOM 契约） ====================

/**
 * stat 列语义：指标 / 当前值 / 可选说明 / 可选变化（变化约定放**最后一列**）。
 * 变化列可整列省略——没有确切变化数据就不渲染趋势元素，不用占位符顶替。
 * 列名识别优先于位置：历史消息的旧列序「指标 / 当前值 / 变化 / 说明」仍能
 * 正确取到趋势与说明，不会把说明误画成涨跌。
 */
const STAT_TREND_COLUMN_RE = /变化|环比|同比|涨跌|增幅|趋势|trend|delta|change/i;
const STAT_NOTE_COLUMN_RE = /说明|备注|注释|note|remark|desc/i;

/**
 * 解析 stat 列角色（列名优先，未标注时按位置约定回落）。返回 -1 = 该角色不存在。
 * 位置约定：第 1/2 列固定为指标与当前值，第 3 列是说明，最后一列是变化；
 * 最后一列已被列名标注为说明时不再猜它是变化。
 */
function resolveStatColumns(columns: readonly string[]): { trend: number; note: number } {
  const trendByLabel = columns.findIndex(col => STAT_TREND_COLUMN_RE.test(col));
  const noteByLabel = columns.findIndex(col => STAT_NOTE_COLUMN_RE.test(col));

  let trend = trendByLabel;
  if (trend < 0 && columns.length >= 3 && noteByLabel !== columns.length - 1) {
    trend = columns.length - 1;
  }

  let note = noteByLabel;
  if (note < 0) {
    for (let i = 2; i < columns.length; i++) {
      if (i !== trend) {
        note = i;
        break;
      }
    }
  }
  return { trend, note };
}

/**
 * 趋势单元格 → 方向 + 展示文本；不构成趋势（空 / 占位符 / 中性文本 / 0）返回 null。
 * 只有「符号 + 数字」才算涨跌（"+12.3%" / "-8.2%" / -8）：单独的 "-"、"—"、
 * "持平" 这类占位或中性值一律不渲染箭头，避免把缺失数据画成下跌。
 */
function trendOf(value: RichCell): { direction: 'up' | 'down'; text: string } | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value === 0) return null;
    return { direction: value < 0 ? 'down' : 'up', text: `${value > 0 ? '+' : ''}${value}` };
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^[+-]\s*[\d.]/.test(text)) return null;
  return { direction: text.startsWith('-') ? 'down' : 'up', text };
}

/**
 * 信封 stat → 统计卡组。产出与 stat-card.ts 完全一致的 DOM
 * （.stat-card-block / .stat-cards / .stat-card…），零新增样式。
 * 变化与说明子元素按数据有无渲染：取不到就不输出（指标 / 当前值仍必填）。
 * 超过 6 行判建模超限（提示词教「第 7 个起改用 table」）：不降源码，
 * 改判为同一份数据的表格——数据不丢，模型偶发超限不再出丑。
 */
function buildStatBlock(env: NormalizedEnvelope): string | null {
  if (env.rows.length > STAT_MAX_ROWS) return buildTableBlock(env);

  const roles = resolveStatColumns(env.columns);
  const cards: string[] = [];
  for (const row of env.rows) {
    const label = row[0] === null ? '' : String(row[0]).trim();
    const value = row[1] === null ? '' : String(row[1]).trim();
    if (!label || !value) continue;
    const trend = roles.trend >= 0 ? trendOf(row[roles.trend]) : null;
    const noteCell = roles.note >= 0 ? row[roles.note] : null;
    const note = noteCell === null ? '' : String(noteCell).trim();

    const parts: string[] = ['<div class="stat-card">'];
    parts.push(`<div class="stat-card-label">${escapeHtml(label)}</div>`);
    parts.push(`<div class="stat-card-value">${escapeHtml(value)}</div>`);
    if (trend) {
      parts.push(
        `<div class="stat-card-trend ${trend.direction}">${TREND_ARROW_SVG}` +
          `<span>${escapeHtml(trend.text)}</span></div>`,
      );
    }
    if (note) {
      parts.push(`<div class="stat-card-note">${escapeHtml(note)}</div>`);
    }
    parts.push('</div>');
    cards.push(parts.join(''));
  }
  if (cards.length === 0) return null;

  return (
    `<div class="stat-card-block">` +
    buildComponentSaveAction() +
    (env.title ? `<div class="stat-card-block-title">${escapeHtml(env.title)}</div>` : '') +
    sourceFootnote(env.source) +
    `<div class="stat-cards">${cards.join('')}</div>` +
    `</div>\n`
  );
}

// ==================== table ====================

/**
 * 数值列判定：非空单元格中可解析数值占比 ≥ 70% 且非空 ≥ 2 个。
 * 右对齐 + 等宽字体由 .num 类承担。
 */
function isNumericColumn(rows: RichCell[][], colIndex: number): boolean {
  let nonNull = 0;
  let numeric = 0;
  for (const row of rows) {
    const cell = row[colIndex];
    if (cell === null || cell === '') continue;
    nonNull++;
    if (typeof cell === 'number') numeric++;
    else if (typeof cell === 'string' && /^[+-]?(\d+(\.\d+)?|\.\d+)/.test(cell.trim())) numeric++;
  }
  return nonNull >= 2 && numeric / nonNull >= 0.7;
}

/**
 * 信封 table → 富表格。
 * 注意：<table> 必须带 class（component-data-table）——markdown 渲染期的
 * wrapTables 会按字面 `<table>` 匹配并包工具栏，带属性即不匹配。
 */
function buildTableBlock(env: NormalizedEnvelope): string | null {
  const numericCols = env.columns.map((_, index) => isNumericColumn(env.rows, index));

  const head = env.columns
    .map((col, index) => `<th${numericCols[index] ? ' class="num"' : ''}>${escapeHtml(col || `列${index + 1}`)}</th>`)
    .join('');

  const body = env.rows
    .map(row =>
      `<tr>${row
        .map((cell, index) => {
          const statusCls = statusClassOf(cell);
          const classes = [numericCols[index] ? 'num' : '', statusCls].filter(Boolean).join(' ');
          return `<td${classes ? ` class="${classes}"` : ''}>${escapeHtml(cellDisplay(cell))}</td>`;
        })
        .join('')}</tr>`,
    )
    .join('');

  return wrapBlock(
    'component-table-block',
    env.title,
    `<div class="component-table-scroll"><table class="component-data-table">` +
      `<thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`,
    env.source,
  );
}

// ==================== timeline ====================

/**
 * 信封 timeline → 纵向时间轴。
 * 列语义（宽松）：状态列按列名（含「状态/status」）识别，其余列依次作为
 * 主文与元信息；状态样式只从状态列读取，避免「完成度 30%」这类正文误判。
 */
function buildTimelineBlock(env: NormalizedEnvelope): string | null {
  const statusCol = env.columns.findIndex(col => /状态|status/i.test(col));
  const labelCols = env.columns.map((_, index) => index).filter(index => index !== statusCol);

  const items: string[] = [];
  for (const row of env.rows) {
    const statusCell = statusCol >= 0 ? row[statusCol] : null;
    const statusCls = statusClassOf(statusCell);
    const stateClass =
      statusCls === 'st-good' ? 'done' :
      statusCls === 'st-doing' ? 'active' :
      statusCls === 'st-bad' ? 'fail' :
      statusCls === 'st-warn' ? 'warn' : 'todo';

    const primary = labelCols
      .slice(0, 2)
      .map(index => plainText(row[index]))
      .filter(Boolean)
      .join(' · ');
    if (!primary) continue;
    const meta = labelCols
      .slice(2)
      .map(index => plainText(row[index]))
      .filter(Boolean)
      .map(text => escapeHtml(text))
      .join('<span class="tl-meta-sep">·</span>');

    items.push(
      `<li class="tl-item ${stateClass}">` +
        `<span class="tl-dot" aria-hidden="true"></span>` +
        `<div class="tl-content">` +
        `<span class="tl-title">${escapeHtml(primary)}</span>` +
        (meta ? `<span class="tl-meta">${meta}</span>` : '') +
        `</div></li>`,
    );
  }
  if (items.length === 0) return null;

  return wrapBlock(
    'component-timeline-block',
    env.title,
    `<ul class="tl-list">${items.join('')}</ul>`,
    env.source,
  );
}

// ==================== tree ====================

/**
 * 信封 tree → 缩进结构树（平铺行 + 宿主计算的缩进，无交互、无嵌套构建——
 * 对任意顺序的输入都稳定）。第 1 列路径（/ 分隔），第 2 列可选备注。
 */
function buildTreeBlock(env: NormalizedEnvelope): string | null {
  const rows: string[] = [];
  const seen = new Set<string>();
  for (const row of env.rows) {
    const rawPath = plainText(row[0]);
    if (!rawPath) continue;
    const segments = rawPath.split(/[/\\]+/).map(s => s.trim()).filter(Boolean);
    if (segments.length === 0) continue;
    const path = segments.join('/');
    if (seen.has(path)) continue;
    seen.add(path);

    const depth = Math.min(segments.length, TREE_MAX_DEPTH);
    const label = segments[segments.length - 1];
    const isBranch = /[\\/]\s*$/.test(rawPath) || segments.length > 1;
    const note = plainText(row[1]);

    rows.push(
      `<div class="tree-row${isBranch ? ' tree-branch' : ''}" data-depth="${depth}"` +
        ` style="padding-left:${(depth - 1) * 16 + 8}px">` +
        `<span class="tree-glyph" aria-hidden="true"></span>` +
        `<span class="tree-label">${escapeHtml(label)}</span>` +
        (note ? `<span class="tree-note">${escapeHtml(note)}</span>` : '') +
        `</div>`,
    );
  }
  if (rows.length === 0) return null;

  return wrapBlock(
    'component-tree-block',
    env.title,
    `<div class="tree-list">${rows.join('')}</div>`,
    env.source,
  );
}

// ==================== insight（关键见解卡） ====================

/**
 * insight 的列角色：一条见解 = 断言 + 证据 + 来源 + 置信度。
 *
 * 角色按**列名语义**识别（模型自选列名，中英文皆可），未命中的列再按出现
 * 顺序兜底补位——这样既尊重模型的列命名习惯，又不因列名不规整而丢内容。
 */
type InsightRole = 'claim' | 'evidence' | 'source' | 'confidence';

const INSIGHT_COLUMN_PATTERNS: readonly { role: InsightRole; pattern: RegExp }[] = [
  // claim 先判（"关键结论" 含 "结论"）；source 先于 evidence（"数据来源" 是出处不是证据）
  { role: 'claim', pattern: /洞察|结论|要点|发现|insight|claim|finding|conclusion|takeaway/i },
  { role: 'source', pattern: /来源|出处|引用|source|citation|reference/i },
  { role: 'evidence', pattern: /证据|依据|支撑|数据|evidence|data|support/i },
  { role: 'confidence', pattern: /置信|可信|信心|确定|confidence|certainty|reliability/i },
];

/** 列 → 角色映射（未认领的列按 claim → evidence → source → confidence 顺序补位） */
function insightColumnRoles(columns: string[]): (InsightRole | null)[] {
  const roles: (InsightRole | null)[] = columns.map(() => null);
  const taken = new Set<InsightRole>();
  for (let i = 0; i < columns.length; i++) {
    const name = plainText(columns[i]);
    if (!name) continue;
    for (const { role, pattern } of INSIGHT_COLUMN_PATTERNS) {
      if (taken.has(role)) continue;
      if (pattern.test(name)) {
        roles[i] = role;
        taken.add(role);
        break;
      }
    }
  }
  // 兜底补位：把没认领的列依次安到还没占用的角色上
  const order: InsightRole[] = ['claim', 'evidence', 'source', 'confidence'];
  for (let i = 0; i < columns.length; i++) {
    if (roles[i] !== null) continue;
    const role = order.find(candidate => !taken.has(candidate));
    if (!role) break;
    roles[i] = role;
    taken.add(role);
  }
  return roles;
}

/** 置信度档位（高 / 中 / 低 / 未验证）；未识别的一律归「未验证」，不美化 */
type ConfidenceLevel = 'high' | 'mid' | 'low' | 'unknown';

function confidenceLevelOf(text: string): ConfidenceLevel {
  const value = plainText(text);
  if (!value) return 'unknown';
  if (/未验证|未核实|未确认|无法确认|unverified|unconfirmed|unknown/i.test(value)) return 'unknown';
  if (/^高|^high|confirmed/i.test(value)) return 'high';
  if (/^中|medium|moderate/i.test(value)) return 'mid';
  if (/^低|low|weak/i.test(value)) return 'low';
  return 'unknown';
}

/**
 * 信封 insight → 关键见解卡组。
 *
 * 一条见解一卡：断言（主文）+ 证据 + 来源 + 置信度徽标。这正是「长段落里
 * 的结论要能被逐条核对」的落地形态——把论证拆成可核对的单元，读者不必
 * 在散文里回溯数字出处。
 *
 * 行数上限 12（超限判建模错误，应改用 table；降级源码视图）。
 */
function buildInsightBlock(env: NormalizedEnvelope): string | null {
  if (env.rows.length > INSIGHT_MAX_ROWS) return null;

  const roles = insightColumnRoles(env.columns);
  const indexOf = (role: InsightRole): number => roles.indexOf(role);
  const claimIdx = indexOf('claim');
  const evidenceIdx = indexOf('evidence');
  const sourceIdx = indexOf('source');
  const confidenceIdx = indexOf('confidence');

  const items: string[] = [];
  for (const row of env.rows) {
    const claim = claimIdx >= 0 ? plainText(row[claimIdx]) : '';
    if (!claim) continue;

    const evidence = evidenceIdx >= 0 ? plainText(row[evidenceIdx]) : '';
    const source = sourceIdx >= 0 ? plainText(row[sourceIdx]) : '';
    const confidence = confidenceIdx >= 0 ? plainText(row[confidenceIdx]) : '';

    const parts: string[] = [`<li class="ins-item">`];
    parts.push('<div class="ins-head">');
    parts.push(`<span class="ins-claim">${escapeHtml(claim)}</span>`);
    if (confidence) {
      parts.push(
        `<span class="ins-conf lv-${confidenceLevelOf(confidence)}">${escapeHtml(confidence)}</span>`,
      );
    }
    parts.push('</div>');

    if (evidence) {
      // 行内小标签用模型自己的列名（"证据" / "Evidence"…），语义与语言都跟模型走
      const label = plainText(env.columns[evidenceIdx]);
      parts.push(
        `<div class="ins-evidence">` +
          (label ? `<span class="ins-label">${escapeHtml(label)}</span>` : '') +
          `${escapeHtml(evidence)}</div>`,
      );
    }
    if (source) {
      const label = plainText(env.columns[sourceIdx]);
      parts.push(
        `<div class="ins-source">` +
          (label ? `<span class="ins-label">${escapeHtml(label)}</span>` : '') +
          `${escapeHtml(source)}</div>`,
      );
    }
    parts.push('</li>');
    items.push(parts.join(''));
  }
  if (items.length === 0) return null;

  return wrapBlock(
    'component-insight-block',
    env.title,
    `<ul class="ins-list">${items.join('')}</ul>`,
    env.source,
  );
}

// ==================== bars（指标条：每行 = 指标 + 数值 + 右侧结论） ====================

/** bars 行数上限（超过 = 建模错误，应改用 table；超限改判为表格，数据不丢） */
const BARS_MAX_ROWS = 20;

type BarsRole = 'label' | 'value' | 'note' | 'tone';

/**
 * bars 的列角色：按**列名语义**识别（中英文皆可），未命中再按数据形态兜底——
 *    value：数值列（指标条的本体）；label：指标名；note：右侧结论文字；tone：着色。
 * 色调列只认列名（数值列里不会混着 good / warn 这种词，但指标名可能叫「状态」）。
 */
const BARS_VALUE_COLUMN_RE = /数值|评分|得分|分值|分数|占比|比例|完成度|value|score|rating|percent|pct|progress/i;
const BARS_TONE_COLUMN_RE = /色调|颜色|色彩|tone|color|colour/i;
const BARS_LABEL_COLUMN_RE = /指标|维度|项目|名称|能力|label|name|metric|item/i;

/** 单元格是否可解析成数值（数值列判定用） */
function isNumericCell(value: RichCell): boolean {
  return coerceNumber(value) !== null;
}

function barsColumnRoles(env: NormalizedEnvelope): (BarsRole | null)[] {
  const roles: (BarsRole | null)[] = env.columns.map(() => null);
  const taken = new Set<number>();

  const claim = (index: number, role: BarsRole): void => {
    roles[index] = role;
    taken.add(index);
  };

  // 1. 色调列：只认列名
  const toneByLabel = env.columns.findIndex(col => BARS_TONE_COLUMN_RE.test(col));
  if (toneByLabel >= 0) claim(toneByLabel, 'tone');

  // 2. 数值列：列名命中且至少有一个数值（个别单元格写坏不该让整列失效）；
  //    否则取数值占比 ≥ 70% 的第一列
  const free = env.columns.map((_, index) => index).filter(index => !taken.has(index));
  let valueCol =
    free.find(
      index => BARS_VALUE_COLUMN_RE.test(env.columns[index]) && env.rows.some(row => isNumericCell(row[index])),
    ) ?? -1;
  if (valueCol < 0) {
    valueCol = free.find(index => isNumericColumn(env.rows, index)) ?? -1;
  }
  if (valueCol < 0) return roles; // 没有数值列：调用方降级
  claim(valueCol, 'value');

  // 3. 指标列：剩余列里先找列名语义命中的，否则取第一列
  const rest = free.filter(index => index !== valueCol);
  const labelCol = rest.find(index => BARS_LABEL_COLUMN_RE.test(env.columns[index])) ?? rest[0] ?? -1;
  if (labelCol >= 0) claim(labelCol, 'label');

  // 4. 其余文本列依次作为右侧结论（多列时按出现顺序拼接）
  for (const index of rest) {
    if (!taken.has(index)) claim(index, 'note');
  }
  return roles;
}

/** 色调列单元格 → 色调：先认色调名（good / warn …），再按状态关键词（完成 / 异常 …）复用表格的判定口径 */
function barsToneOfCell(value: RichCell): ItemTone {
  if (typeof value !== 'string') return 'info';
  const text = value.trim();
  if (!text || text.length > 30) return 'info';
  const explicit = resolveItemTone(text);
  if (explicit) return explicit;
  const status = statusClassOf(value);
  return status === 'st-good' ? 'good' : status === 'st-warn' ? 'warn' : status === 'st-bad' ? 'bad' : 'info';
}

/**
 * 信封 bars → 指标条组。
 *
 * 每行 = 指标名 + 一条按数值占比填充的横条 + 右侧结论；数值满格取可选字段 max，
 * 未声明时按 100（全部取值都是 0~1 的小数时按 1）；超出满格的值钳到满格。
 * 超过 20 行判建模超限（提示词教「超出改用 table」）：改判为表格，数据不丢。
 */
function buildBarsBlock(env: NormalizedEnvelope): string | null {
  if (env.rows.length > BARS_MAX_ROWS) return buildTableBlock(env);

  const roles = barsColumnRoles(env);
  const indexOf = (role: BarsRole): number => roles.indexOf(role);
  const valueIdx = indexOf('value');
  const labelIdx = indexOf('label');
  const toneIdx = indexOf('tone');
  const noteIdxs = roles.map((role, index) => (role === 'note' ? index : -1)).filter(index => index >= 0);
  if (valueIdx < 0 || labelIdx < 0) return null;

  const values = env.rows.map(row => coerceNumber(row[valueIdx]));
  const validValues = values.filter((value): value is number => value !== null);
  if (validValues.length === 0) return null;

  // 满格：显式 max 优先；否则全部取值都在 0~1 之间且至少一个带小数 → 按 1（比例 / 系数写法），
  // 其余按 100（评分 / 百分比）
  let max = env.max;
  if (max <= 0) {
    const allFraction =
      validValues.every(value => value >= 0 && value <= 1) && validValues.some(value => !Number.isInteger(value));
    max = allFraction ? 1 : 100;
  }

  const rowsHtml = env.rows.map(row => {
    const label = labelIdx >= 0 ? plainText(row[labelIdx]) : '';
    const value = coerceNumber(row[valueIdx]);
    const note = noteIdxs
      .map(index => plainText(row[index]))
      .filter(Boolean)
      .join(' · ');
    // 右侧文字：有结论列显示结论；否则显示数值本身（非 100 满格时带满格，如 4.2 / 5）
    const valueText = value === null ? '' : String(value);
    const valueLabel = `${valueText}${max !== 100 ? ` / ${max}` : ''}${env.unit ? ` ${env.unit}` : ''}`;
    const right = note || valueLabel;
    const percent = value === null ? 0 : Math.min(100, Math.max(0, (value / max) * 100));
    const tone = toneIdx >= 0 ? barsToneOfCell(row[toneIdx]) : 'info';

    return (
      `<div class="bar-row${value === null ? ' bar-row-empty' : ''}" data-tone="${tone}">` +
      `<div class="bar-head">` +
      `<span class="bar-label">${escapeHtml(label || '—')}</span>` +
      (right ? `<span class="bar-note">${escapeHtml(right)}</span>` : '') +
      `</div>` +
      `<div class="bar-track" role="progressbar" aria-valuemin="0" aria-valuemax="100"` +
      ` aria-valuenow="${Math.round(percent).toFixed(0)}"${label ? ` aria-label="${escapeHtml(label)}"` : ''}>` +
      `<span class="bar-fill" style="width:${percent.toFixed(2)}%"></span>` +
      `</div>` +
      `</div>`
    );
  });

  return wrapBlock('component-bars-block', env.title, `<div class="bar-list">${rowsHtml.join('')}</div>`, env.source);
}

// ==================== 统一分发 ====================

/** 信封 → 同步组件 HTML；类型不属于同步集或结构不满足返回 null（降级源码） */
export function buildEnvelopeComponentBlock(env: NormalizedEnvelope): string | null {
  switch (env.type) {
    case 'stat':
      return buildStatBlock(env);
    case 'bars':
      return buildBarsBlock(env);
    case 'table':
      return buildTableBlock(env);
    case 'timeline':
      return buildTimelineBlock(env);
    case 'tree':
      return buildTreeBlock(env);
    case 'insight':
      return buildInsightBlock(env);
    default:
      return null;
  }
}

// ==================== diff（原生围栏，非信封） ====================

/**
 * ```diff 围栏 → 行级着色 diff 块（unified diff 语法；任何文本都可着色，
 * 无失败路径——着不了色的行按上下文展示）。头部带 +N −M 统计徽标。
 */
export function buildDiffBlock(code: string): string {
  const text = (code ?? '').slice(0, DIFF_MAX_CHARS).replace(/\r\n/g, '\n');
  const lines = text.split('\n').slice(0, DIFF_MAX_LINES);

  let added = 0;
  let removed = 0;
  const lineHtml: string[] = [];
  for (const line of lines) {
    let cls = 'ctx';
    if (line.startsWith('+++') || line.startsWith('---')) {
      cls = 'meta';
    } else if (line.startsWith('+')) {
      cls = 'add';
      added++;
    } else if (line.startsWith('-')) {
      cls = 'del';
      removed++;
    } else if (line.startsWith('@@')) {
      cls = 'meta';
    }
    lineHtml.push(`<span class="diff-line ${cls}">${escapeHtml(line) || ' '}</span>`);
  }
  if (text.length > DIFF_MAX_CHARS || lines.length >= DIFF_MAX_LINES) {
    lineHtml.push(`<span class="diff-line meta">…（内容过长已截断）</span>`);
  }

  return (
    `<div class="diff-block">` +
    `<div class="diff-header">` +
    `<span class="diff-label">${escapeHtml(t('sidepanel.chat.componentDiffLabel'))}</span>` +
    `<span class="diff-stats"><span class="diff-add-count">+${added}</span>` +
    `<span class="diff-del-count">−${removed}</span></span>` +
    buildComponentSaveActionInline() +
    `</div>` +
    `<pre class="diff-body">${lineHtml.join('')}</pre>` +
    `</div>\n`
  );
}
