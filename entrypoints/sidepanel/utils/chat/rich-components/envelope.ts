/** Bounded JSON parsing and normalization for column-based rich components. */

import { ENVELOPE_COMPONENT_TYPES } from './registry';

// ==================== 资源上限（提示词不教模型记上限；超限由此层兜底） ====================

/** 围栏源码最大字符数（信封数据以表格为主，20K 已远超「一屏可读」上限） */
const MAX_FENCE_CHARS = 20_000;
/** 列数上限（超出判结构性失败：过宽表格是建模错误，截断反而误导） */
const MAX_COLUMNS = 12;
/** 行数上限（超出截断保留前缀——时间序列多给一些行属正常） */
const MAX_ROWS = 200;
/** 单元格字符串上限（超出截断；表格/图表展示均不需要更长） */
const MAX_CELL_CHARS = 1_200;
/** 标题上限（超出截断） */
const MAX_TITLE_CHARS = 80;
/** kind / unit 上限（超出截断；kind 非法值由派生层回落） */
const MAX_AUX_CHARS = 20;
/**
 * 来源说明上限（信封级 source 字段）。
 * 组件级来源标注是「敏感数据必须附来源」纪律的落地形态：一行短说明
 * （机构·报告·年份 或 页面 URL）足够，长引用交回正文，不进组件。
 */
const MAX_SOURCE_CHARS = 200;
const CHART_KIND_ALIASES = new Set(['bar', 'line', 'area', 'pie', 'scatter', 'radar', 'funnel', 'gauge', 'heatmap']);
const METRIC_LABEL = /^(?:label|name|metric|item|指标|名称|项目|维度)$/i;
const METRIC_VALUE = /^(?:value|score|current|count|progress|值|数值|当前值|得分|评分|完成度)$/i;

// ==================== 类型 ====================

export type RichCell = string | number | boolean | null;

export type RichEnvelopeType = 'chart' | 'stat' | 'bars' | 'table' | 'timeline' | 'tree' | 'insight';

/** 归一化后的信封：下游可信任的结构（字段齐全、行列对齐、单元格类型收敛） */
export interface NormalizedEnvelope {
  type: RichEnvelopeType;
  title: string;
  /**
   * 组件级来源说明（可选）。「敏感数据必须附来源」纪律的落地形态：
   * 模型给出这块数据的出处（机构·报告·年份 或 页面 URL），由宿主渲染成
   * 组件脚注。空串 = 未提供（渲染时不显示脚注）。
   */
  source: string;
  /** chart 可选图型偏好（未经合法性校验，由 derive-chart 决定采纳与否） */
  kind: string;
  /** 数值轴单位（chart 轴名 / bars 数值后缀；空串 = 未提供） */
  unit: string;
  /** bars 满格值（未提供或非正数 = 0，由构建器按数据形态推断） */
  max: number;
  columns: string[];
  rows: RichCell[][];
}

export type EnvelopeParseResult =
  | { ok: true; envelope: NormalizedEnvelope }
  | { ok: false; error: string };

// ==================== 工具 ====================

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampText(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/** Read standalone numeric values, never a numeric prefix in prose or dates. */
export function coerceNumber(value: RichCell): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[%％]?$/i.test(text)) return null;
  const parsed = Number(text.replace(/[,％%]/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

// ==================== 容错 JSON ====================

/**
 * 字符串感知的最小修复：单遍扫描（非正则替换），逐字符跟踪字符串边界，
 * 修复只发生在字符串之外——字符串内容里的 ",]"、撇号永远不被触碰：
 *   1. 尾逗号剔除：字符串外的逗号后若紧跟 } / ]（允许中间空白）则丢弃；
 *   2. 单引号字符串转双引号（Python 习惯）：逐串转换，串内双引号转义、
 *      \' 收敛为 '；混合引号风格同样安全（逐串判定，无跨词配对风险）。
 * 未终止字符串 / 其他语法损伤不修复，交由 JSON.parse 失败 → 源码降级。
 */
function repairJsonText(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  /** 字符串外的悬置逗号：见到 } / ] 丢弃，见到其他非空白内容 flush */
  let pendingComma = false;

  const flushComma = (): void => {
    if (pendingComma) {
      out += ',';
      pendingComma = false;
    }
  };

  while (i < n) {
    const ch = text[i];

    if (ch === '"') {
      flushComma();
      // 双引号字符串：原样拷贝（尊重转义序列）
      let j = i + 1;
      out += '"';
      while (j < n) {
        const c = text[j];
        if (c === '\\' && j + 1 < n) {
          out += c + text[j + 1];
          j += 2;
          continue;
        }
        out += c;
        j++;
        if (c === '"') break;
      }
      i = j;
      continue;
    }

    if (ch === "'") {
      flushComma();
      // 单引号字符串 → 双引号：串内双引号转义，\' 收敛，其余原样
      let j = i + 1;
      out += '"';
      while (j < n) {
        const c = text[j];
        if (c === '\\' && j + 1 < n) {
          const escaped = text[j + 1];
          out += escaped === "'" ? "'" : c + escaped;
          j += 2;
          continue;
        }
        if (c === "'") {
          j++;
          break;
        }
        out += c === '"' ? '\\"' : c;
        j++;
      }
      out += '"';
      i = j;
      continue;
    }

    if (ch === ',') {
      flushComma();
      pendingComma = true;
      i++;
      continue;
    }

    if (ch === '}' || ch === ']') {
      pendingComma = false; // 尾逗号：丢弃
      out += ch;
      i++;
      continue;
    }

    if (pendingComma && /\s/.test(ch)) {
      i++;
      continue;
    }
    flushComma();
    if (/[TFNu]/.test(ch) && (i === 0 || /[\s:,\[]/.test(text[i - 1]))) {
      const literal = /^(True|False|None|undefined)(?=[\s,}\]]|$)/.exec(text.slice(i));
      if (literal) {
        out += literal[0] === 'True' ? 'true' : literal[0] === 'False' ? 'false' : 'null';
        i += literal[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  // 末尾悬置逗号（EOF 前的逗号）：丢弃（无闭合结构，本就非法）
  return out;
}

/**
 * 两级解析：严格 → 字符串感知修复 → 严格。
 * 修复不触碰字符串内容（见 repairJsonText），修复后仍失败则放弃。
 */
export function parseComponentJson(raw: string): unknown {
  const text = raw.trim();
  if (!text || text.length > MAX_FENCE_CHARS) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    /* 落入修复路径 */
  }
  try {
    return JSON.parse(repairJsonText(text));
  } catch {
    return undefined;
  }
}

// ==================== 归一化 ====================

/** 单元格收敛：对象/数组 stringify 兜底、超长截断、undefined → null */
function normalizeCell(value: unknown): RichCell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
    return text.length > MAX_CELL_CHARS ? text.slice(0, MAX_CELL_CHARS - 1) + '…' : text;
  } catch {
    return null;
  }
}

/** 列名收敛：String + 截断（列名进 HTML 表头与图例，必须收敛长度） */
function normalizeColumn(value: unknown): string {
  if (isPlainObject(value)) value = value.label ?? value.title ?? value.name ?? value.key;
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return clampText(value, MAX_CELL_CHARS);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** Localized field names are a common model deviation, not arbitrary schema
 * inference. Canonical values win, and aliases still pass the same validation. */
function canonicalFields(root: Record<string, unknown>): Record<string, unknown> {
  return {
    ...root,
    type: root.type ?? root['类型'],
    title: root.title ?? root['标题'],
    source: root.source ?? root['来源'],
    columns: root.columns ?? root.headers ?? root.cols ?? root['列'] ?? root['列名'] ?? root['表头'],
    rows: root.rows ?? root['行'] ?? root['数据行'],
  };
}

/**
 * 解析并归一化 ```component 围栏源码。
 * 失败原因面向源码降级展示（用户与模型都可读），不外泄异常对象。
 */
export function parseRichEnvelope(raw: string, recover = false): EnvelopeParseResult {
  const text = (raw ?? '').trim();
  if (!text) {
    return { ok: false, error: '组件数据为空' };
  }
  if (text.length > MAX_FENCE_CHARS) {
    return { ok: false, error: `组件数据超过 ${MAX_FENCE_CHARS} 字符上限` };
  }

  return normalizeRichEnvelope(parseComponentJson(text), recover);
}

export function normalizeRichEnvelope(parsed: unknown, recover = false): EnvelopeParseResult {
  if (parsed === undefined) {
    return { ok: false, error: 'JSON 解析失败（存在无法自动修复的语法错误）' };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: '组件数据必须是单个 JSON 对象' };
  }

  // 包装解包：{data:{...}} / {chart:{...}} 提级（模型偶发的双层包装习惯）。
  // 合并而非替换：外层的 type / title 等元字段在内层缺失时保留
  let root = canonicalFields(parsed);
  if (root.rows == null) {
    for (const wrapper of ['data', 'chart', 'component']) {
      const wrapped = root[wrapper];
      const inner = isPlainObject(wrapped) ? canonicalFields(wrapped) : null;
      if (inner && (inner.columns !== undefined || inner.rows !== undefined)) {
        root = canonicalFields({ ...root, ...Object.fromEntries(Object.entries(inner).filter(([, value]) => value !== undefined)) });
        break;
      }
    }
  }

  const rawType = typeof root.type === 'string' ? root.type.trim().toLowerCase() : '';
  const aliases: Readonly<Record<string, string>> = {
    stats: 'stat', ranking: 'bars', progress: 'bars', 'bar-chart': 'chart', 'line-chart': 'chart',
    'data-table': 'table', '数据表': 'table', '时间轴': 'timeline', '指标': 'stat', '图表': 'chart',
  };
  const impliedKind = rawType.replace(/-chart$/, '');
  const impliedChart = CHART_KIND_ALIASES.has(impliedKind);
  const type = impliedChart ? 'chart' : Object.prototype.hasOwnProperty.call(aliases, rawType) ? aliases[rawType] : rawType;
  const useTable = !ENVELOPE_COMPONENT_TYPES.has(type) && recover;
  if (!ENVELOPE_COMPONENT_TYPES.has(type) && !useTable) {
    return { ok: false, error: `未知组件类型 "${clampText(type || '(缺失)', 40)}"` };
  }

  // rows：数组 / 对象数组 / 名值映射 三种形态收敛
  const labels = root.labels ?? root.categories;
  const values = root.values ?? root.data;
  const pairs = type === 'chart' && Array.isArray(labels) && Array.isArray(values)
    ? labels.map((label, index) => [label, values[index]]) : undefined;
  const rawRows = root.rows ?? pairs ?? root.data ?? root.values ?? (useTable ? undefined : root.items);
  let rowSources: unknown[] = [];
  if (Array.isArray(rawRows)) {
    rowSources = rawRows;
  } else if (isPlainObject(rawRows)) {
    // {"苹果":3,"香蕉":5} → [[苹果,3],[香蕉,5]]（占比/单系列数据的常见写法）
    rowSources = Object.entries(rawRows).map(([key, value]) => [key, value]);
  } else {
    return { ok: false, error: 'rows（数据行数组）缺失或类型错误' };
  }
  if (rowSources.length === 0) {
    return { ok: false, error: 'rows（数据行数组）为空' };
  }
  rowSources = rowSources.slice(0, MAX_ROWS);

  if (!recover && root.columns !== undefined && (!Array.isArray(root.columns) || !root.columns.length)) {
    return { ok: false, error: 'columns 必须是非空列名数组' };
  }
  const rawColumns = Array.isArray(root.columns) ? root.columns : [];
  const headers = rawColumns.map(normalizeColumn);
  const declaredKeys = rawColumns.map((col, index) => isPlainObject(col) && typeof col.key === 'string' ? col.key : headers[index]);
  const objectRows = rowSources.filter(isPlainObject);
  let inferredKeys = objectRows.length ? [...new Set(objectRows.flatMap(Object.keys))] : [];
  if (type === 'stat' || type === 'bars') {
    const label = inferredKeys.find(key => METRIC_LABEL.test(key));
    const metric = inferredKeys.find(key => METRIC_VALUE.test(key));
    if (label && metric) inferredKeys = [label, metric, ...inferredKeys.filter(key => key !== label && key !== metric)];
  }
  const rowWidth = Math.max(...rowSources.map(row => Array.isArray(row) ? row.length : 1));
  const useKeys = inferredKeys.length > 0 && (headers.every(header => !header)
    || (objectRows.length === rowSources.length && !declaredKeys.some(key => inferredKeys.includes(key))));
  const width = useKeys ? inferredKeys.length : rawColumns.length || rowWidth;
  if (width === 0 || width > MAX_COLUMNS) {
    return { ok: false, error: `列数必须在 1 到 ${MAX_COLUMNS} 之间` };
  }
  if (!recover && type === 'chart' && root.columns === undefined && width < 2) {
    return { ok: false, error: '无法从数据行推断出图表的类目和数值列' };
  }
  const keys = useKeys ? inferredKeys : declaredKeys;
  const columns = Array.from({ length: width }, (_, index) => useKeys ? normalizeColumn(keys[index]) : headers[index] ?? '');

  const rows: RichCell[][] = rowSources.map(rowSource => {
    let cells: unknown[];
    if (Array.isArray(rowSource)) {
      cells = rowSource;
    } else if (isPlainObject(rowSource)) {
      cells = keys.map(key => (Object.prototype.hasOwnProperty.call(rowSource, key) ? rowSource[key] : null));
    } else {
      cells = [rowSource];
    }
    // 行长对齐：短补 null、长截断（与 columns 严格同宽——下游派生无需再判）
    const aligned: RichCell[] = [];
    for (let i = 0; i < columns.length; i++) {
      aligned.push(normalizeCell(cells[i]));
    }
    return aligned;
  });

  const title = typeof root.title === 'string' ? clampText(root.title.trim(), MAX_TITLE_CHARS) : '';
  const source = typeof root.source === 'string' ? clampText(root.source.trim(), MAX_SOURCE_CHARS) : '';
  const kind = typeof root.kind === 'string' ? clampText(root.kind.trim().toLowerCase(), MAX_AUX_CHARS)
    : impliedChart ? impliedKind : '';
  const unit = typeof root.unit === 'string' ? clampText(root.unit.trim(), MAX_AUX_CHARS) : '';
  // bars 满格值：只接受正数（数字或可解析字符串），其余视为未提供
  const rawMax = root.max ?? root['满格'];
  let max = 0;
  if (typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax > 0) {
    max = rawMax;
  } else if (typeof rawMax === 'string') {
    const parsedMax = Number(rawMax.trim().replace(/,/g, ''));
    if (Number.isFinite(parsedMax) && parsedMax > 0) max = parsedMax;
  }

  return {
    ok: true,
    envelope: {
      type: useTable ? 'table' : type as RichEnvelopeType,
      title,
      source,
      kind,
      unit,
      max,
      columns,
      rows,
    },
  };
}
