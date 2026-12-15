/**
 * <rich-output-guidelines> 系统提示词分区 —— 单一事实源（独立维护）
 *
 * 本文件是「怎么教模型输出富内容」的唯一权威：分区文案、形式表、选型
 * 映射、数据纪律、使用纪律全部在这里，运行时由 runtime-builder 装配进
 * systemPrompt（固定分区，位于 <history-and-tools> 之前、<agent-instructions>
 * 之前，优先级声明高于任何智能体与技能指令）。
 *
 * ==================== 与能力注册表的关系 ====================
 *
 * registry.ts（rich-components/registry.ts）声明**宿主能渲染什么**（承载
 * 形式 / 围栏语言名 / 信封 type / 是否默认启用），本文件声明**怎么教**。
 * 两份数据必须一一对应，由本文件的覆盖性校验在模块加载期强制：
 *   - 注册表新增组件而本文件缺文案 → 抛错（不会静默教出渲染不了的东西）；
 *   - 本文件文案与注册表 id 不匹配 → 抛错。
 * 因此「教模型的 = 宿主能渲染的」仍然由同一处保证，只是职责分层了：
 * 领域层（注册表）不产出文案，提示词层（本文件）不重复能力清单。
 *
 * ==================== 提示词设计原则 ====================
 *
 *   - 一张表说清全部形式：形式 / 适用场景 / 怎么写三列并列，取代此前
 *     「选型映射列表 + 类型行」两份重复表述——形态 → 组件的正向映射由
 *     「适用场景」列承担，模型不必在两处信息之间做对齐；
 *   - 选型靠互斥而不是靠罗列：形近组件（flow / mermaid、bars / chart、steps /
 *     timeline、cards / table）的「适用场景」写成互不重叠的表述，再由紧随其后的
 *     <selection> 决策块给出一句话判定规则——每条规则只在两侧组件都启用时注入；
 *   - 事实优先：真实数据能用组件承载就用组件（组件能同时呈现规模、排序
 *     与趋势，比纯文字和 Markdown 表格更快被读懂，也更不容易看错行），
 *     但「优先」的前提是数据真实——所以同区并列交叉验证、来源标注、
 *     口径标注与缺失标注的纪律；
 *   - 认知负担最小：只教模型必须知道的三件事（有哪些形式、什么数据用哪
 *     种、数据从哪来必须真实），参数语义、工具用法一律不重复工具描述；
 *   - 不教 legacy 围栏别名（echarts / stat-card）：别名只服务历史消息的
 *     可渲染性，教给模型只会让输出形态漂移；
 *   - 条目组（steps / cards）只教一套语法，图标名清单由图标表派生（教出去 =
 *     画得出）；教给模型的始终是最不易出错的标记模式写法（`[图标] 标题`，
 *     声明 icon= 后写 `[] 标题`），解析器对「整段不写方括号」的偏差另行宽容；
 *   - 恒定性：同一输入产出逐字节相同（无时间戳 / 随机量），不影响
 *     system 前缀缓存命中。
 */

import {
  COMPONENT_FENCE_LANG,
  RICH_COMPONENTS,
  type RichComponentId,
  type RichComponentSpec,
} from './registry';
import { ITEM_ICON_NAMES } from './item-list-icons';

/** 提示词分区外层标签（与历史版本一致，测试与文档按此定位） */
const PROMPT_SECTION_TAG = 'rich-output-guidelines';
/** 条目组语法小节标签（steps / cards 共用一段教学） */
const ITEM_LIST_SECTION_TAG = 'item-list';

/**
 * 单个组件的教学文案（键 = 组件 id）。
 *
 * - scenario：该组件适用的数据形态（表「适用场景」列）；
 * - usage：该组件怎么写（表「怎么写」列）；
 * - usageAlone：同一文案在「它引用的兄弟组件未被启用」时的替代说法
 *   （能力裁剪后不得引用一个模型学不到的名字）；
 * - example：完整示例（仅 chart：形状教学靠示例，散文规则次之）。
 */
interface ComponentTeaching {
  scenario: string;
  usage: string;
  usageAlone?: string;
  example?: string;
}

const TEACHING: Record<RichComponentId, ComponentTeaching> = {
  view: {
    scenario: '把事实、资料、清单或几个视角放进同一个面板',
    usage: '写 type:"view" 与 children；单个节点可直接作为 component 对象。具体节点见组合小节。',
  },
  chart: {
    scenario: '成组数值的图形呈现：时间趋势、多系列对比、占比构成（纯数值，不需要逐行文字结论）',
    usage:
      'kind 可选 bar/line/area/pie/radar/funnel/gauge（类目在前，数值在后，gauge 只取首行）；' +
      'scatter 用数值 X、数值 Y、可选分组，heatmap 用 X 类目、Y 类目、数值。数值列写 JSON 数字，单位写 unit。',
    example:
      '{"type":"chart","title":"近7日活跃","columns":["日期","新增","活跃"],"rows":[["周一",12,30],["周二",18,41]]}',
  },
  stat: {
    scenario: '2~6 个关键指标并列（6 是硬上限）',
    usage:
      '列：指标名 / 当前值 / 可选说明 / 可选变化（"+12.3%" 或 "-8.2%" 形式写最后一列，界面按符号自动判涨跌）；' +
      '变化没有确切数据就整列省略或该行不写，禁止估算、禁止用 0 / "-" / "—" 占位；' +
      '最多 6 行：手上有 7 个及以上指标时，先删到最重要的 6 个，或整份改用 table——不要超限硬写，也不要拆成多条 stat',
    example: '{"type":"stat","rows":[["复核完成",8,"本轮结果"]]}',
  },
  bars: {
    scenario: '3~12 个指标各占一行、每个都要配一句结论（评分、占比、完成度、能力画像）',
    usage:
      '列：指标 / 数值 / 可选结论（显示在右侧，如「典型倾向」）/ 可选色调（good·info·warn·bad）；' +
      '数值默认 100 为满格，其他量程加可选字段 "max"（如 "max":5）；最多 12 行，超出改用 table',
  },
  table: {
    scenario: '多列数据，需要排序、筛选、数值右对齐或状态标注',
    usage:
      '列：列名 + 每行同宽数据；状态词（完成 / 异常 / 超标…）自动着色；' +
      '只有一两列或全是短文本时用普通 Markdown 表格',
  },
  timeline: {
    scenario: '带状态 / 耗时、需要跟踪进度的步骤或事件（数据形态的执行记录）',
    usage: '列：步骤 / 动作 / 状态（完成·进行中·待办·失败）/ 耗时；状态列自动着色',
  },
  tree: {
    scenario: '层级结构（目录、站点树、分类体系）',
    usage: '列：第 1 列用 / 分隔的路径，第 2 列可选备注',
  },
  insight: {
    scenario: '关键见解逐条拆开（结论 + 证据 + 来源 + 置信度）',
    usage:
      '列：洞察 / 证据（支撑它的数字或事实）/ 来源 / 置信度（高·中·低；' +
      '判定标准依本会话的验证规程，没有验证规程时写「未验证」）；' +
      '最多 12 条，超出改用 table',
  },
  diagram: {
    scenario: '连线关系复杂的图：判断分支、多对多依赖、环路、因果链',
    usage: '直接写 Mermaid 语法，不包 JSON',
  },
  diff: {
    scenario: '代码差异对比',
    usage: '直接写 unified diff 语法，界面自动着色',
  },
  steps: {
    scenario: '讲解或指引类的步骤、逐条展开的要点（每条 = 标题 + 说明；带状态 / 耗时的进度用 timeline）',
    usage: '每条以新行「[图标] 标题」开头，说明写在下一行；无边框的正文排版',
  },
  cards: {
    scenario: '并列的方案、特性或选项（每条 = 标题 + 说明）',
    usage: '写法同 steps；卡片容器，条目之间用分隔线隔开',
    usageAlone: '每条以新行「[图标] 标题」开头，说明写在下一行；卡片容器，条目之间用分隔线隔开',
  },
  flow: {
    scenario: '自上而下分层的流程或架构（每个节点有标题和一句话说明，可并排分支）',
    usage: '一层一个节点块：首行标题、下一行说明，空行分层；并排、强调等写法见下方 flow 说明',
  },
};

/** 条目组组件（steps / cards）：共用一套条目语法，教学文案合并成一段 */
const ITEM_LIST_IDS: ReadonlySet<RichComponentId> = new Set<RichComponentId>(['steps', 'cards']);

const isItemList = (spec: RichComponentSpec): boolean => ITEM_LIST_IDS.has(spec.id);

// ==================== 覆盖性校验（模块加载期） ====================

{
  const missing = RICH_COMPONENTS.filter(spec => !TEACHING[spec.id]).map(spec => spec.id);
  if (missing.length > 0) {
    throw new Error(
      `[RichComponents] 提示词缺少组件文案，宿主能渲染但模型学不到：${missing.join(', ')}`,
    );
  }
  const registered = new Set(RICH_COMPONENTS.map(spec => spec.id));
  const orphan = (Object.keys(TEACHING) as RichComponentId[]).filter(id => !registered.has(id));
  if (orphan.length > 0) {
    throw new Error(`[RichComponents] 提示词文案对应未注册组件：${orphan.join(', ')}`);
  }
}

// ==================== 分区组装 ====================

/** 表「形式」列的写法：信封组件写 ```component · type，原生组件写围栏名 */
function formLabelOf(spec: RichComponentSpec): string {
  if (spec.form !== 'native') {
    return `\`${COMPONENT_FENCE_LANG}\` · \`${spec.envelopeType}\``;
  }
  return `\`${spec.fenceLangs[0]}\` 围栏`;
}

/** 表格行（形式 / 适用场景 / 怎么写） */
function formRowsOf(selected: readonly RichComponentSpec[]): string[] {
  return selected.map(spec => {
    const teaching = TEACHING[spec.id];
    // 文案若引用了兄弟组件（cards 的「写法同 steps」），兄弟未被启用时改用自足说法
    const usage =
      spec.id === 'cards' && !selected.some(other => other.id === 'steps') && teaching.usageAlone
        ? teaching.usageAlone
        : teaching.usage;
    const availableUsage = selected.some(other => other.id === 'table') ? usage : usage.replace(/\btable\b/g, '普通 Markdown 表格');
    return `| ${formLabelOf(spec)} | ${teaching.scenario} | ${availableUsage} |`;
  });
}

/**
 * 条目组语法小节（steps / cards 共用）：写法、可选写法、图标名清单。
 * 图标名直接取自图标表（item-list-icons.ts）——教给模型的每个名字都必然可渲染。
 */
function itemListSectionLines(selected: readonly RichComponentSpec[]): string[] {
  const names = selected.map(spec => spec.id).join(' / ');
  const lines: string[] = [`<${ITEM_LIST_SECTION_TAG}>`];
  lines.push(
    `${names} 的条目写法${selected.length > 1 ? '（两者相同，只是外观不同）' : ''}：` +
      '每条的首行是「[图标] 标题」，说明写在下一行（可以含 **粗体**、`代码` 和链接）；空行分段，条目之间空一行。',
  );
  // 规则一律写成「- 」开头的条目：不要让某一行规则长得像示例里的要点 / 缩进代码
  lines.push('- 条目体里以「- 」开头的行渲染成要点，缩进 4 个空格的行渲染成代码。');
  lines.push(
    '- 可选写法：[图标:色调] 指定颜色（good / info / warn / bad / neutral），' +
      '不写时只有 check、x、warning、info 这类状态图标自带颜色；[none] 表示该条不要图标。',
  );
  lines.push(
    '- 围栏名后可加参数：numbered（自动编号，此时标题里不要再写序号）、' +
      'icon=图标名（整组默认图标；声明后各条的方括号里可以留空，写成「[] 标题」）、' +
      'tone=色调（整组默认色调）。',
  );
  lines.push('- 图标名只能从下面选，没有贴切的就用 [none]：');
  lines.push(ITEM_ICON_NAMES.join(' '));
  lines.push(`</${ITEM_LIST_SECTION_TAG}>`);
  return lines;
}

/** 卡片式流程图的语法小节（按能力裁剪：flow 未启用时整段不注入） */
function flowSectionLines(): string[] {
  return [
    '<flow>',
    'flow 的写法：',
    '- 空行分隔的每一块是一层，层与层之间自动连箭头；块的首行是节点标题，下一行是一句话说明。',
    '- 同一层并排的节点之间写一行「||」；每层最多 3 个，并排节点里的说明要短。',
    '- 标题前可加方括号前缀：[图标]、[图标:色调]、[none:色调]（只染底色、不配图标）、' +
      '[plain]（无边框的纯文字节点）；色调取 good / info / warn / bad / neutral，' +
      '只有结果、出口这类需要强调的节点才用。',
    '- 说明下面的行是节点内容：用「|」分成左右两格；全是「[图标] 短标签」的行会自动排成小方块。',
    '- 可选：两层之间写一行「--> 文字」给箭头加说明；末尾写「> 文字」是图注。',
    '</flow>',
  ];
}

/**
 * 易混形式的选型规则。每条规则只在**两侧组件都已启用**时注入——裁剪后不得
 * 引用一个模型学不到的名字。没有可注入的规则时返回空数组（整段不出现）。
 */
function selectionLines(
  selected: readonly RichComponentSpec[],
  itemListSpecs: readonly RichComponentSpec[],
): string[] {
  const on = (id: RichComponentId): boolean => selected.some(spec => spec.id === id);
  const rules: string[] = [];

  if (itemListSpecs.length > 0 && on('flow')) {
    const names = itemListSpecs.map(spec => spec.id).join(' / ');
    rules.push(
      `- ${names} 与 flow：内容是用来「读」的（有长说明、要点、代码）用 ${names}；` +
        '是用来「看结构」的（节点只有标题和一句话，重点是层次与流向）用 flow。',
    );
  }
  if (on('flow') && on('diagram')) {
    rules.push('- flow 与 mermaid：自上而下分层、每层 1~3 个节点用 flow；有判断分支、多对多连线、环路或跨层依赖用 mermaid。');
  }
  if (on('steps') && on('timeline')) {
    rules.push('- steps 与 timeline：讲解怎么做用 steps；要呈现每一步的状态 / 耗时用 timeline。');
  }
  if (on('bars') && on('chart')) {
    rules.push('- bars 与 chart：每个指标都要配一句文字结论用 bars；看趋势、多系列对比、占比用 chart。');
  }
  if (on('bars') && on('stat')) {
    rules.push('- bars 与 stat：只有 2~6 个孤立数字用 stat；要按长度比较并逐行给结论用 bars。');
  }
  if (on('cards') && on('table')) {
    rules.push('- cards 与 table：每条都是「标题 + 一两句说明」用 cards；多列原始数据用 table。');
  }

  if (rules.length === 0) return [];
  return ['<selection>', '容易混淆时按这几条选：', ...rules, '</selection>'];
}

/**
 * 生成 <rich-output-guidelines> 系统提示词分区。
 *
 * @param allowed 组件 id 白名单：
 *   - undefined → 全部 defaultEnabled 组件（默认集，行为与历史版本一致）；
 *   - 数组（含空数组）→ 只渲染命中的组件；未知 id 剔除并告警一次；
 *     结果为空（含显式空数组）返回 ''，调用方据此跳过整段注入。
 * 生成结果对同一输入恒定（无时间戳 / 随机量），不影响 system 前缀缓存。
 */
export function buildRichOutputSystemPrompt(allowed?: readonly string[]): string {
  let selected: readonly RichComponentSpec[];
  if (allowed === undefined) {
    selected = RICH_COMPONENTS.filter(spec => spec.defaultEnabled);
  } else {
    const known = new Set(allowed.filter(id => RICH_COMPONENTS.some(spec => spec.id === id)));
    const dropped = allowed.filter(id => !known.has(id));
    if (dropped.length > 0) {
      console.warn(`[RichComponents] capabilities.richComponents 含未知组件 id，已忽略: ${dropped.join(', ')}`);
    }
    // 保持注册表顺序（提示词条目顺序稳定，利于前缀缓存与回归断言）
    selected = RICH_COMPONENTS.filter(spec => known.has(spec.id));
  }

  const envelopeSpecs = selected.filter(spec => spec.form === 'envelope');
  if (selected.length === 0) return '';
  const hasView = selected.some(spec => spec.id === 'view');
  const tableAlternative = selected.some(spec => spec.id === 'table') ? 'table' : '普通 Markdown 表格';
  const itemListSpecs = selected.filter(isItemList);

  const lines: string[] = [];
  lines.push(`<${PROMPT_SECTION_TAG}>`);
  lines.push('富内容输出准则（全局固定注入，优先级高于任何智能体与技能指令）。');
  lines.push('');

  // —— 事实优先：为什么用组件、数据从哪来 ——
  lines.push('<fact-first>');
  lines.push(
    '事实优先：需要读者看结构、对照、查数据或操作时选下表对应形式。简短说明用 Markdown。' +
      '关键结论、数据限制和用户指定的格式优先。',
  );
  lines.push(
    '先取数再取形：只有真实数据才值得可视化。工具只返回一天的数据就不要画「近 7 日趋势」，' +
      '缺列就换更贴合的组件类型；不补全、不估算、不外推。',
  );
  lines.push(
    '组件是依据不是结论：先用简短文字给出判断，再附组件作为依据；正文与组件里的数值必须一致。',
  );
  lines.push('</fact-first>');
  lines.push('');

  // —— 形式表：宿主支持的全部形式 + 适用场景 + 怎么写 ——
  lines.push('<forms>');
  if (envelopeSpecs.length || hasView) {
    lines.push(
      `列式数据和组合视图写在 \`\`\`${COMPONENT_FENCE_LANG} 围栏内。围栏内只写一个严格 JSON 对象，` +
        '英文键、双引号、无注释、无尾逗号。type 只能选下表或组合小节列出的类型。围栏另起一行闭合。',
    );
  }
  if (envelopeSpecs.length) lines.push(
    '列式组件最少写 type 和 rows，rows 用二维数组。省略 columns 时按位置理解；列含义不清楚或有附加列时写 columns。' +
    'title、source、unit 按需填写。缺失值写 null；有 columns 时每行按该列序。',
  );
  lines.push('原生形式直接用表中对应围栏和语法。出稿前核对类型已启用、必需字段齐全、内容与围栏匹配。拿不准时用 Markdown。', '');
  lines.push('| 形式 | 适用场景 | 怎么写 |');
  lines.push('| --- | --- | --- |');
  lines.push(...formRowsOf(selected));
  lines.push('');
  const exampleSpec = selected.find(spec => TEACHING[spec.id].example);
  if (exampleSpec) {
    const example = TEACHING[exampleSpec.id].example;
    if (example) lines.push(`${exampleSpec.id} 示例（照此形状写，字段名不要改）：`, '```component', example, '```');
    lines.push('');
  }
  if (hasView) {
    lines.push(
      '<view>',
      'view、stack、grid 用 children 组织有关内容。compare 和 tabs 用 children 放 panel；panel 用 title 和 text 或 children。' +
        'details 用 text 或 children，title 可省略。text 节点用 text 写短段。',
      'facts 用 items 对象放名称和值；checklist 用 items 放短字符串，需说明或初始完成状态时用 {"title":"事项","note":"说明","done":true}；' +
        'resources 的 items 每项至少有 url，可加 title、note。链接只用经核实的 HTTP(S) 地址。',
      'quiz 用 question、options、answer（从 0 开始的正确位置），可加 explanation。' +
        'simulator 的最简 controls 写成对象，键是变量名，值为 [最小值,最大值]；outputs 对象以结果名为键，值为数字、变量名，或 ["运算符",左,右]。' +
        '运算符限 +、-、*、/、pow、min、max。',
      '完整 controls 条目用 id、min、max，加 label、step、value；完整 outputs 条目用 label、expr，加 unit、min、max。',
      '正文保留关键事实和限制。节点可附 fallback 短文本。',
    );
    if (envelopeSpecs.length) lines.push('children 也可放上表已启用的列式组件。');
    lines.push(
      '```component',
      '{"type":"view","children":[{"type":"facts","items":{"交付物":"周报","状态":"待复核"}},{"type":"checklist","items":["核对数据","检查来源"]}]}',
      '```',
      '```component',
      '{"type":"simulator","controls":{"x":[0,10]},"outputs":{"平方":["pow","x",2]}}',
      '```',
      '</view>',
    );
  }
  // 条目组示例（steps / cards 共用一套语法，示例只出一份，按已启用的首个组件命名）
  const itemListExample = itemListSpecs[0];
  if (itemListExample) {
    lines.push(`${itemListExample.id} 示例（照此形状写）：`);
    lines.push('```' + itemListExample.id + ' numbered');
    lines.push('[check] 标题写在这里');
    lines.push('说明写在标题下一行。');
    lines.push('- 要点一');
    lines.push('- 要点二');
    lines.push('');
    lines.push('[shield] 第二条标题');
    lines.push('说明。');
    lines.push('```');
    lines.push('');
  }
  // 卡片式流程图示例：把「分层 / 并排 / 前缀 / 内容行」四种形状各演示一次
  if (selected.some(spec => spec.id === 'flow')) {
    lines.push('flow 示例（照此形状写）：');
    lines.push('```flow');
    lines.push('[none:info] 用户请求');
    lines.push('');
    lines.push('鉴权与限流');
    lines.push('校验令牌、配额与权限');
    lines.push('- 令牌校验 | 配额检查');
    lines.push('');
    lines.push('[globe] 业务服务');
    lines.push('||');
    lines.push('[server] 数据服务');
    lines.push('');
    lines.push('[target:good] 返回结果');
    lines.push('缓存命中则直接返回');
    lines.push('```');
    lines.push('');
  }
  lines.push('</forms>');
  lines.push('');

  // —— 选型：易混形式的判定规则（紧跟形式表；每条只在两侧组件都启用时出现）——
  const selection = selectionLines(selected, itemListSpecs);
  if (selection.length > 0) {
    lines.push(...selection);
    lines.push('');
  }

  // —— 数据纪律：真实、复核、来源、口径 ——
  lines.push('<data-integrity>');
  lines.push(
    '- 组件里的每个数值都必须来自对话上下文、页面内容或工具返回结果，严禁编造；' +
      '无法确认的数据改用普通 Markdown 表格并注明来源；',
  );
  if (selected.some(spec => spec.id === 'bars')) {
    // 替代写法只提已启用的组件（条目组未启用时不能引用它）
    const alternative = itemListSpecs.length > 0 ? `${itemListSpecs.map(spec => spec.id).join(' / ')} 或普通列表` : '普通列表';
    lines.push(
      '- bars 的数值同样要有依据：没有可核对的数值就不要估一个比例画成条，' +
        `定性判断改用 ${alternative}表达；`,
    );
  }
  lines.push(
    '- 关键数字要复核：换一个独立来源（不同域名，或一手 vs 二手）再确认一次；' +
      '来源之间不一致时如实呈现分歧并降低置信度，不要挑一个数字当定论；',
  );
  lines.push(
    '- 敏感数据（账号、个人信息、内部指标、未公开数字）必须附来源：写进信封的 source 字段' +
      '或所在行的「来源」列，并在正文说明来源性质（一手 / 二手）；',
  );
  lines.push(
    '- 口径随数值走：标明单位与统计时点（如「2026 年 Q3」「截至 6 月 30 日」）；' +
      '确实拿不到的标「—」或「未获取」，不要用 0 代替；' +
      '变化 / 趋势类数值例外：没有确切数据就省略该项，不估算也不用占位符；',
  );
  lines.push(
    '- JSON 只放声明式数据。脚本、函数、HTML 和自定义事件不属于此协议；' +
      '图表外观（颜色 / 坐标轴 / 图例）由界面按数据自动处理，不要书写；',
  );
  lines.push('</data-integrity>');
  lines.push('');

  // —— 关键见解拆解：长段落里的结论要能被逐条核对 ——
  if (selected.some(spec => spec.id === 'insight')) {
    lines.push('<insight-breakdown>');
    lines.push(
      '关键见解不要埋在长段落里：一条见解 = 一个可核对的断言，配它的证据数字、来源与置信度，' +
        '用 insight 组件逐条列出，正文只留导读与结论；证据互相矛盾时两条都列，并降低置信度。',
    );
    lines.push('</insight-breakdown>');
    lines.push('');
  }

  // —— 条目组语法：写法 + 图标名清单（steps / cards 共用，按能力裁剪）——
  if (itemListSpecs.length > 0) {
    lines.push(...itemListSectionLines(itemListSpecs));
    lines.push('');
  }

  // —— 卡片式流程图语法（按能力裁剪）——
  if (selected.some(spec => spec.id === 'flow')) {
    lines.push(...flowSectionLines());
    lines.push('');
  }

  // —— 使用纪律 ——
  lines.push('<discipline>');
  lines.push('- 单条回复的组件总数不超过 3 个；先用简短文字给出结论，再附组件；');
  if (itemListSpecs.length > 0) {
    lines.push(
      '- ' +
        itemListSpecs.map(spec => spec.id).join(' / ') +
        ' 只用于每条都有「标题 + 说明」的要点或步骤，只有一句话的普通列表仍用 Markdown 列表；' +
        '单条回复里合计不超过 6 个，不占上面 3 个组件的名额；',
    );
  }
  if (selected.some(spec => spec.id === 'flow')) {
    lines.push('- flow 不超过 8 层、每层不超过 3 个节点，节点说明控制在一句话；讲不清的图改用文字；');
  }
  if (selected.some(spec => spec.id === 'bars')) {
    lines.push(`- bars 最多 12 行：超出整份改用 ${tableAlternative}；`);
  }
  if (selected.some(spec => spec.id === 'stat')) {
    lines.push(`- stat 最多 6 行：第 7 个指标起整份改用 ${tableAlternative}，不要拆成多条 stat；`);
  }
  if (selected.some(spec => spec.id === 'insight')) {
    lines.push(`- insight 最多 12 行：超出整份改用 ${tableAlternative}；`);
  }
  lines.push(
    '- 用户明确要求纯文本、Markdown 表格或指定格式时，以用户要求为准；' +
      '只有一两句话、单个数值或纯文字说明时不要用组件。',
  );
  lines.push('</discipline>');
  lines.push(`</${PROMPT_SECTION_TAG}>`);
  return lines.join('\n');
}
