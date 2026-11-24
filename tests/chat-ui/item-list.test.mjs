/**
 * 条目组（```steps / ```cards 原生围栏）回归测试
 *
 * 富组件体系的新成员：图标 + 标题 + 说明的条目列表（steps = 无边框正文排版，
 * cards = 卡片容器）。本文件覆盖它独有的一整条链路：
 *
 *   1. 注册表：两个组件已登记、单数别名、默认启用；
 *   2. 图标库：规范名全部可解析、别名 / 大小写 / 驼峰 / 全角 / emoji 变体
 *      选择符归一、色调解析、「图标:色调」与「色调:图标」、认不出回落中性圆点；
 *   3. 提示词：形式表两行在场、图标名清单与图标表逐字一致（教出去 = 画得出）、
 *      示例在场、能力裁剪（单独启用时不得引用未启用的兄弟组件）、恒定性；
 *   4. 解析器：条目首行 / 导语 / 说明段 / 要点 / 缩进代码（含代码内空行、
 *      包了一层围栏的代码）/ 可选参数（info string 与围栏首行两种位置）/
 *      漏写方括号的兜底 / 方括号说明行不被误判 / 上限留痕；
 *   5. 构建器：两种布局的 DOM 契约（JSDOM）、图标栏列宽、编号、色调、
 *      整组默认图标 / 色调、XSS 转义、宿主回调异常兜底、空内容返回 null；
 *   6. markdown 渲染器集成：围栏分发、条目内代码块（高亮 + 复制按钮）、
 *      保存按钮、开关关闭降级、流式稳定边界；
 *   7. 静态样式断言：两列网格列宽变量、plain 无边框、card 分隔线、色调着色。
 *
 * 运行：node tests/chat-ui/item-list.test.mjs   （或 npm run test:chat-ui）
 */

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import MarkdownIt from 'markdown-it';

const root = process.cwd();
const outfile = path.resolve('node_modules/.cache/item-list.mjs');
mkdirSync(path.dirname(outfile), { recursive: true });

await build({
  stdin: {
    contents: [
      "export { markdownRenderer } from './entrypoints/sidepanel/utils/chat/markdown-renderer';",
      "export { parseItemList, buildItemListBlock } from './entrypoints/sidepanel/utils/chat/rich-components/item-list';",
      "export { ITEM_ICON_NAMES, ITEM_TONES, normalizeIconToken, resolveItemIcon, resolveItemTone } from './entrypoints/sidepanel/utils/chat/rich-components/item-list-icons';",
      "export { RICH_COMPONENTS, findRichComponentByFenceLang } from './entrypoints/sidepanel/utils/chat/rich-components/registry';",
      "export { buildRichOutputSystemPrompt } from './entrypoints/sidepanel/utils/chat/rich-components/rich-output-prompt';",
      "export { findStableBoundary } from './entrypoints/sidepanel/utils/chat/stable-boundary';",
      "export { setSaveLabel } from './entrypoints/sidepanel/utils/chat/component-image-save';",
      "export { setLocale } from './utils/i18n/core';",
    ].join('\n'),
    loader: 'ts',
    resolveDir: root,
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  loader: { '.css': 'empty' },
  plugins: [
    {
      name: 'alias-at',
      setup(api) {
        api.onResolve({ filter: /^@\// }, args => {
          const base = path.join(root, args.path.slice(2));
          for (const candidate of [base, `${base}.ts`, path.join(base, 'index.ts')]) {
            if (existsSync(candidate) && statSync(candidate).isFile()) return { path: candidate };
          }
          return { path: base };
        });
      },
    },
  ],
});

// —— DOM 环境（必须在导入被测模块之前就绪：markdown-renderer 加载时即安装 document 级委托）——
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.test/' });
for (const key of ['window', 'document', 'Element', 'HTMLElement', 'Node', 'MouseEvent', 'KeyboardEvent']) {
  globalThis[key] = dom.window[key];
}

const {
  markdownRenderer,
  parseItemList,
  buildItemListBlock,
  ITEM_ICON_NAMES,
  ITEM_TONES,
  normalizeIconToken,
  resolveItemIcon,
  resolveItemTone,
  RICH_COMPONENTS,
  findRichComponentByFenceLang,
  buildRichOutputSystemPrompt,
  findStableBoundary,
  setSaveLabel,
  setLocale,
} = await import(pathToFileURL(outfile).href);

setLocale('zh-CN');

/** 构建器直测用的行内渲染器（与生产实例同一组选项；生产路径由 markdownRenderer 注入） */
const inlineMd = new MarkdownIt({ html: false, linkify: true, typographer: true, breaks: true });
const inline = text => inlineMd.renderInline(text);
const plainDeps = { layout: 'plain', renderInline: inline };
const cardDeps = { layout: 'card', renderInline: inline };

const count = (text, needle) => text.split(needle).length - 1;
const FENCE = '`'.repeat(3);
const fenceOf = (lang, body) => `${FENCE}${lang}\n${body}\n${FENCE}`;
/** 不可见格式字符用码点构造：写进源码的字面量看不见，极易被编辑器 / 格式化工具破坏 */
const VS16 = String.fromCharCode(0xfe0f); // emoji 变体选择符（带它的警告三角是两个码点）
const BOM = String.fromCharCode(0xfeff); // 字节序标记

/** 参考图的形态：图标 + 标题 + 说明，条目之间夹代码 */
const STEPS_SOURCE = [
  '[check] 第一步：安装连接器',
  '后端创建一条用户级安装记录：',
  '',
  '    installation_id = inst_A_001',
  '    connector_id    = claude-code',
  '',
  '这个**时候不启动 Docker**，也不重新安装 Claude Code。',
  '',
  '[key] 第二步：配置自己的 API Key',
  'API Key 被加密保存到凭证服务。',
  '- 要点一',
  '- 要点二',
].join('\n');

// ==================== 1. 注册表 ====================

{
  const ids = RICH_COMPONENTS.map(spec => spec.id);
  assert.ok(ids.includes('steps') && ids.includes('cards'), '条目组两个组件已登记');
  assert.equal(findRichComponentByFenceLang('steps')?.id, 'steps');
  assert.equal(findRichComponentByFenceLang('cards')?.id, 'cards');
  // 单数别名：模型偶发的单复数笔误也能渲染（别名不进提示词）
  assert.equal(findRichComponentByFenceLang('step')?.id, 'steps');
  assert.equal(findRichComponentByFenceLang('card')?.id, 'cards');
  for (const id of ['steps', 'cards']) {
    const spec = RICH_COMPONENTS.find(candidate => candidate.id === id);
    assert.equal(spec.form, 'native', `${id} 是原生 DSL 围栏`);
    assert.equal(spec.defaultEnabled, true, `${id} 进入默认能力集`);
  }
  assert.equal(findRichComponentByFenceLang('items'), undefined, '未登记的名字不命中注册表');
}

// ==================== 2. 图标库 ====================

{
  assert.equal(new Set(ITEM_ICON_NAMES).size, ITEM_ICON_NAMES.length, '规范图标名必须唯一');
  assert.ok(ITEM_ICON_NAMES.length >= 50, `图标库覆盖面（实际 ${ITEM_ICON_NAMES.length} 个）`);

  // 教给模型的每个名字都必须可渲染，且产物是静态 SVG 片段
  for (const name of ITEM_ICON_NAMES) {
    const resolved = resolveItemIcon(name);
    assert.equal(resolved.kind, 'icon', `规范名 ${name} 必须命中图标表`);
    assert.ok(resolved.svg.length > 0, `${name} 有 SVG 片段`);
    assert.ok(/^[a-z][a-z-]*$/.test(name), `${name} 是小写连字符词`);
    assert.ok(ITEM_TONES.includes(resolved.tone), `${name} 的默认色调在枚举内`);
    // SVG 片段只含几何图元：没有任何可承载脚本 / 事件 / 外链的元素
    assert.ok(!/<(script|image|use|foreignObject|a|style|iframe)\b/i.test(resolved.svg), `${name} 的片段只含图元`);
    assert.ok(!/\son[a-z]+=/i.test(resolved.svg), `${name} 的片段不含事件属性`);
  }

  // 三张参考图里出现的图标必须在库中
  for (const required of [
    'check',
    'check-circle',
    'shield',
    'box',
    'key',
    'chat',
    'compass',
    'network',
    'target',
    'users',
  ]) {
    assert.ok(ITEM_ICON_NAMES.includes(required), `参考图图标 ${required} 在库中`);
  }

  // 别名 / 书写变体 / emoji：都落到与规范名同一个图标
  const ALIASES = [
    ['✅', 'check'],
    ['✔', 'check'],
    ['done', 'check'],
    ['Circle_Check', 'check-circle'],
    ['circleCheck', 'check-circle'],
    ['❌', 'x'],
    ['times', 'x'],
    ['error', 'x-circle'],
    ['⚠' + VS16, 'warning'],
    ['alert', 'warning'],
    ['🛡' + VS16, 'shield'],
    ['password', 'key'],
    ['📦', 'box'],
    ['package', 'box'],
    ['message', 'chat'],
    ['💬', 'chat'],
    ['🧭', 'compass'],
    ['graph', 'network'],
    ['🎯', 'target'],
    ['people', 'users'],
    ['💡', 'bulb'],
    ['lightbulb', 'bulb'],
    ['🚀', 'rocket'],
    ['💻', 'code'],
    ['📄', 'file'],
    ['🔍', 'search'],
    ['⚡', 'zap'],
    ['🔧', 'tool'],
    ['⚙' + VS16, 'settings'],
    ['📊', 'chart'],
    ['🌐', 'globe'],
    ['🔗', 'link'],
    ['📅', 'calendar'],
    ['🧩', 'puzzle'],
    ['🧠', 'brain'],
    ['✨', 'sparkles'],
    ['🏠', 'home'],
    ['📝', 'note'],
    ['🤖', 'bot'],
    ['👍', 'like'],
    ['🎓', 'learn'],
  ];
  for (const [alias, canonical] of ALIASES) {
    const resolved = resolveItemIcon(alias);
    assert.equal(resolved.kind, 'icon', `别名 ${alias} 可解析`);
    assert.equal(resolved.svg, resolveItemIcon(canonical).svg, `别名 ${alias} → ${canonical}`);
  }

  // 归一：大小写 / 下划线 / 驼峰 / 全角 / 首尾标点
  assert.equal(normalizeIconToken('  Check_Circle  '), 'check-circle');
  assert.equal(normalizeIconToken('checkCircle'), 'check-circle');
  assert.equal(normalizeIconToken('ＣＨＥＣＫ'), 'check', '全角字母归一');
  assert.equal(normalizeIconToken(':shield:'), 'shield', '首尾标点剔除');
  assert.equal(resolveItemIcon('Check-Circle').svg, resolveItemIcon('check-circle').svg, '大小写不敏感');

  // 明确「不要图标」
  for (const token of ['', 'none', 'NONE', 'no-icon', 'blank']) {
    assert.deepEqual(resolveItemIcon(token), { kind: 'none', svg: '', tone: 'neutral' }, `"${token}" = 不要图标`);
  }
  // 认不出：中性圆点占位，永不抛出
  for (const token of ['rocketship', 'hologram', 'a'.repeat(60), '🎯🎯', '表情', '<script>']) {
    const resolved = resolveItemIcon(token);
    assert.equal(resolved.kind, 'fallback', `"${token}" 回落中性圆点`);
    assert.equal(resolved.svg, '', '回落时不产出任何模型字符串');
    assert.equal(resolved.tone, 'neutral');
  }

  // 色调：受控枚举 + 别名
  assert.deepEqual([...ITEM_TONES], ['good', 'info', 'warn', 'bad', 'neutral']);
  assert.equal(resolveItemTone('success'), 'good');
  assert.equal(resolveItemTone('warning'), 'warn');
  assert.equal(resolveItemTone('danger'), 'bad');
  assert.equal(resolveItemTone('primary'), 'info');
  assert.equal(resolveItemTone('grey'), 'neutral');
  assert.equal(resolveItemTone('bogus'), null);
  assert.equal(resolveItemTone(''), null);

  // 「图标:色调」与「色调:图标」都认；不写色调取图标自带色调
  assert.equal(resolveItemIcon('check:neutral').tone, 'neutral', '显式中性覆盖自带绿色');
  assert.equal(resolveItemIcon('check:bad').tone, 'bad');
  assert.equal(resolveItemIcon('bad:check').tone, 'bad', '色调写在前面也认');
  assert.equal(resolveItemIcon('check:bad').svg, resolveItemIcon('check').svg, '色调不改变图形');
  assert.equal(resolveItemIcon('shield').tone, 'neutral', '对象图标默认中性');
  assert.equal(resolveItemIcon('check').tone, 'good', '状态图标自带颜色');
  assert.equal(resolveItemIcon('x').tone, 'bad');
  assert.equal(resolveItemIcon('warning').tone, 'warn');
  assert.equal(resolveItemIcon('info').tone, 'info');
  assert.equal(resolveItemIcon('check:不是色调').tone, 'good', '认不出的色调回落图标自带色调');
  assert.equal(resolveItemIcon('none:good').kind, 'none', '[none:色调] 仍是不要图标');
  // 色调值不进任何标记位置：产物里没有模型字符串
  assert.equal(resolveItemIcon('check:" onmouseover="alert(1)').svg, resolveItemIcon('check').svg);
}

// ==================== 3. 提示词 ====================

{
  const prompt = buildRichOutputSystemPrompt();
  assert.ok(prompt.includes('| `steps` 围栏 |'), 'steps 形式表行在场');
  assert.ok(prompt.includes('| `cards` 围栏 |'), 'cards 形式表行在场');
  assert.ok(prompt.includes('<item-list>') && prompt.includes('</item-list>'), '条目语法小节在场');
  assert.ok(prompt.includes(ITEM_ICON_NAMES.join(' ')), '图标名清单与图标表逐字一致（教出去 = 画得出）');
  assert.ok(prompt.includes('good / info / warn / bad / neutral'), '色调枚举在场');
  assert.ok(prompt.includes('```steps numbered'), '完整示例在场');
  assert.ok(prompt.includes('「[图标] 标题」'), '条目首行形状在场');
  assert.ok(prompt.includes('写成「[] 标题」'), 'icon= 教的是标记模式写法（多段说明不被切开）');
  assert.ok(prompt.includes('带状态 / 耗时的进度用 timeline'), 'steps 与 timeline 的适用场景有明确分工');
  // 语法小节的每一行规则都以「- 」开头：没有哪一行长得像示例里的要点 / 缩进代码
  const section = prompt.slice(prompt.indexOf('<item-list>'), prompt.indexOf('</item-list>'));
  const ruleLines = section.split('\n').filter(line => line.includes('渲染成要点') || line.includes('可选写法'));
  assert.equal(ruleLines.length, 2);
  assert.ok(ruleLines.every(line => line.startsWith('- ')), '规则行是条目，不会被读成示例的一部分');
  assert.ok(prompt.includes('写法同 steps'), '两者都启用时 cards 引用 steps 的写法');
  assert.ok(prompt.includes('不占上面 3 个组件的名额'), '与数据组件的名额纪律衔接');
  // 恒定性（system 前缀缓存安全）
  assert.equal(prompt, buildRichOutputSystemPrompt(), '提示词生成必须恒定');
  // 既有的「不得教」约束不受影响
  assert.ok(!prompt.includes('```echarts') && !prompt.includes('stat-card') && !prompt.includes('series'));

  // 能力裁剪：单独启用时不得引用一个模型学不到的名字
  const stepsOnly = buildRichOutputSystemPrompt(['steps']);
  assert.ok(stepsOnly.includes('| `steps` 围栏 |'));
  assert.ok(stepsOnly.includes('<item-list>'));
  assert.ok(stepsOnly.includes('```steps numbered'));
  assert.ok(!stepsOnly.includes('cards'), '未声明 cards 时不得出现');

  const cardsOnly = buildRichOutputSystemPrompt(['cards']);
  assert.ok(cardsOnly.includes('| `cards` 围栏 |'));
  assert.ok(cardsOnly.includes('每条以新行「[图标] 标题」开头'), 'cards 单独启用时写法自足');
  assert.ok(cardsOnly.includes('```cards numbered'));
  assert.ok(!cardsOnly.includes('steps'), 'cards 单独启用时不得引用未启用的 steps');

  // 两者都未声明：整段小节、示例与纪律都不注入
  const none = buildRichOutputSystemPrompt(['chart', 'stat']);
  assert.ok(!none.includes('<item-list>'));
  assert.ok(!none.includes('steps') && !none.includes('cards'));
  assert.ok(!none.includes('```steps') && !none.includes('```cards'));
}

// ==================== 4. 解析器 ====================

{
  // 基本形态：条目首行 + 说明段 + 要点 + 缩进代码
  const parsed = parseItemList(STEPS_SOURCE);
  assert.equal(parsed.items.length, 2, '两个条目');
  assert.deepEqual(parsed.lead, []);
  assert.equal(parsed.items[0].iconToken, 'check');
  assert.equal(parsed.items[0].toneToken, '');
  assert.equal(parsed.items[0].title, '第一步：安装连接器');
  assert.deepEqual(parsed.items[0].blocks, [
    { kind: 'paragraph', lines: ['后端创建一条用户级安装记录：'] },
    { kind: 'code', lang: '', code: 'installation_id = inst_A_001\nconnector_id    = claude-code' },
    { kind: 'paragraph', lines: ['这个**时候不启动 Docker**，也不重新安装 Claude Code。'] },
  ]);
  assert.deepEqual(parsed.items[1].blocks, [
    { kind: 'paragraph', lines: ['API Key 被加密保存到凭证服务。'] },
    { kind: 'points', points: ['要点一', '要点二'] },
  ]);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.hiddenCount, 0);
  assert.deepEqual(parsed.options, { numbered: false, start: 1, defaultIcon: undefined, defaultTone: null });
}

{
  // 导语：首个条目之前的行原样保留
  const parsed = parseItemList('安装之前请先确认环境：\n\n[check] 已安装 Node\n版本 ≥ 20');
  assert.deepEqual(parsed.lead, ['安装之前请先确认环境：', '']);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].title, '已安装 Node');
}

{
  // 条目首行的各种写法
  const parsed = parseItemList(
    [
      '[x:bad] 带色调',
      '[good:shield] 色调写在前',
      '[none] 明确不要图标',
      '[] 空方括号',
      '[✅] emoji 图标',
      '[Check_Circle] 大小写与下划线',
      '  [check] 最多三个空格缩进',
      '[check] ## 带 Markdown 标题标记的标题',
      '[check]',
      '只有说明没有标题',
    ].join('\n'),
  );
  assert.equal(parsed.items.length, 9, '每一行都是条目首行');
  // 解析器只按分隔符拆出原始两半；「色调写在前」的交换在图标解析阶段完成
  assert.deepEqual(
    parsed.items.map(item => [item.iconToken, item.toneToken]),
    [
      ['x', 'bad'],
      ['good', 'shield'],
      ['none', ''],
      [null, ''],
      ['✅', ''],
      ['Check_Circle', ''],
      ['check', ''],
      ['check', ''],
      ['check', ''],
    ],
  );
  assert.equal(parsed.items[7].title, '带 Markdown 标题标记的标题', '标题标记被剥掉');
  assert.equal(parsed.items[8].title, '', '无标题条目允许存在');
  assert.deepEqual(parsed.items[8].blocks, [{ kind: 'paragraph', lines: ['只有说明没有标题'] }]);
}

{
  // 方括号说明行不被误判成条目首行
  const parsed = parseItemList('[check] 标题\n[1] 参考资料\n[注意] 请先备份\n[see docs] 相关文档\n数组 a[0] 的值');
  assert.equal(parsed.items.length, 1, '脚注 / 中文词 / 带空格的引用都不是条目首行');
  assert.deepEqual(parsed.items[0].blocks[0].lines, [
    '[1] 参考资料',
    '[注意] 请先备份',
    '[see docs] 相关文档',
    '数组 a[0] 的值',
  ]);
}

{
  // 要点行：`- ` 后必须有空格；圆点符号可紧跟中文；*斜体*开头不算要点
  const parsed = parseItemList('[check] 标题\n- 短横要点\n* 星号要点\n+ 加号要点\n•中文圆点\n· 间隔点\n*斜体*开头的一行\n-5 度到 10 度');
  assert.deepEqual(parsed.items[0].blocks[0].points, ['短横要点', '星号要点', '加号要点', '中文圆点', '间隔点']);
  assert.deepEqual(parsed.items[0].blocks[1].lines, ['*斜体*开头的一行', '-5 度到 10 度']);
}

{
  // 代码：Tab 缩进 / 代码内空行 / 更深的缩进保留 / 包了一层围栏取语言名 / 未闭合的围栏保持字面
  const tabbed = parseItemList('[check] 标题\n\tline1\n\tline2');
  assert.equal(tabbed.items[0].blocks[0].code, 'line1\nline2');

  const withBlank = parseItemList('[check] 标题\n    line1\n\n    line2\n\n说明文字');
  assert.deepEqual(withBlank.items[0].blocks, [
    { kind: 'code', lang: '', code: 'line1\n\nline2' },
    { kind: 'paragraph', lines: ['说明文字'] },
  ]);

  const deeper = parseItemList('[check] 标题\n    def f():\n        return 1');
  assert.equal(deeper.items[0].blocks[0].code, 'def f():\n    return 1', '只剥一层缩进');

  const fenced = parseItemList('[check] 标题\n    ```js\n    const a = 1;\n    ```');
  assert.deepEqual(fenced.items[0].blocks, [{ kind: 'code', lang: 'js', code: 'const a = 1;' }]);

  const tilde = parseItemList('[check] 标题\n    ~~~bash\n    npm i\n    ~~~');
  assert.equal(tilde.items[0].blocks[0].lang, 'bash');

  const unclosed = parseItemList('[check] 标题\n    ```js\n    const a = 1;');
  assert.equal(unclosed.items[0].blocks[0].lang, '', '未闭合的围栏不当成语言提示');
  assert.equal(unclosed.items[0].blocks[0].code, '```js\nconst a = 1;');
}

{
  // 内容块顺序与源码一致：段 → 代码 → 段 → 要点 → 代码
  const parsed = parseItemList('[check] 标题\n段落一\n    code\n段落二\n- 要点\n    code2');
  assert.deepEqual(
    parsed.items[0].blocks.map(block => block.kind),
    ['paragraph', 'code', 'paragraph', 'points', 'code'],
  );
  assert.deepEqual(parsed.items[0].blocks[0].lines, ['段落一'], '代码之后另起一段');
}

{
  // 可选参数：info string 位置
  const info = parseItemList('[check] A', 'numbered icon=check tone=warn start=5');
  assert.deepEqual(info.options, { numbered: true, start: 5, defaultIcon: 'check', defaultTone: 'warn' });

  const off = parseItemList('[check] A', 'numbered=false');
  assert.equal(off.options.numbered, false, 'numbered=false 关闭编号');
  assert.equal(parseItemList('[check] A', 'numbered=0').options.numbered, false);

  // 非法 / 未知取值一律忽略，保持缺省
  const tolerant = parseItemList('[check] A', 'hologram tone=bogus start=abc start=-3 icon=none');
  assert.equal(tolerant.options.numbered, false);
  assert.equal(tolerant.options.defaultTone, null, '认不出的色调被忽略');
  assert.equal(tolerant.options.start, 0, '负数起始序号钳到 0');
  assert.equal(tolerant.options.defaultIcon, 'none');

  assert.equal(parseItemList('[check] A', 'start=99999').options.start, 999, '起始序号有上限');
  // 带引号 / 逗号的 token（模型把参数写成一串标点分隔的词）
  const quoted = parseItemList('[check] A', '"numbered", icon=check;');
  assert.equal(quoted.options.numbered, true);
  assert.equal(quoted.options.defaultIcon, 'check');
}

{
  // 可选参数：被写进围栏首行（不渲染成导语）
  const parsed = parseItemList('numbered icon=check\n[check] A\n说明');
  assert.equal(parsed.options.numbered, true);
  assert.equal(parsed.options.defaultIcon, 'check');
  assert.deepEqual(parsed.lead, [], '参数行不进导语');
  assert.equal(parsed.items.length, 1);

  // 首行不是参数形状 → 仍是导语
  const notOptions = parseItemList('numbered steps are listed below\n[check] A');
  assert.deepEqual(notOptions.lead, ['numbered steps are listed below']);
  assert.equal(notOptions.options.numbered, false);

  // info string 与首行参数同时存在：首行覆盖 info string
  const both = parseItemList('numbered=false\n[check] A', 'numbered');
  assert.equal(both.options.numbered, false);
}

{
  // 段落模式（宽容写法）：漏写方括号——按空行分段，每段首行当标题，内容照常可读
  const parsed = parseItemList('Windows 主方案：Junction + Java NIO\n不要求管理员权限。\n\nLinux/macOS：Symbolic Link\n与 Windows 共用目录引用。');
  assert.equal(parsed.items.length, 2);
  assert.deepEqual(parsed.lead, []);
  assert.equal(parsed.items[0].iconToken, null, '回落整组默认图标');
  assert.equal(parsed.items[0].title, 'Windows 主方案：Junction + Java NIO');
  assert.deepEqual(parsed.items[0].blocks, [{ kind: 'paragraph', lines: ['不要求管理员权限。'] }]);
  assert.equal(parsed.items[1].title, 'Linux/macOS：Symbolic Link');

  // 只有一段也没写方括号：仍是一条
  const single = parseItemList('只有一段\n说明');
  assert.equal(single.items.length, 1);
  assert.equal(single.items[0].title, '只有一段');
}

{
  // 段落模式的判据是「首个条目首行之前已有 ≥2 段」：混写（前面不写方括号、
  // 中间夹一条 [none]）也能切对——预览实测暴露过的缺口
  const mixed = parseItemList(
    [
      '需求梳理',
      '与业务方确认范围。',
      '',
      '技术方案',
      '给出两个候选。',
      '',
      '[none] 风险登记',
      '只列不解决。',
      '',
      '灰度发布',
      '先放 5% 流量观察 24 小时。',
    ].join('\n'),
  );
  assert.deepEqual(
    mixed.items.map(item => [item.title, item.iconToken]),
    [
      ['需求梳理', null],
      ['技术方案', null],
      ['风险登记', 'none'],
      ['灰度发布', null],
    ],
    '四段各成一条，[none] 那条保留显式标记',
  );
  assert.deepEqual(mixed.lead, []);
  assert.deepEqual(mixed.items[3].blocks, [{ kind: 'paragraph', lines: ['先放 5% 流量观察 24 小时。'] }]);

  // 段落模式下：空行之后的要点 / 代码行仍属于上一条（不另起一条）
  const continued = parseItemList('需求梳理\n- 确认范围\n\n    code line\n\n技术方案\n说明');
  assert.deepEqual(
    continued.items.map(item => item.title),
    ['需求梳理', '技术方案'],
  );
  assert.deepEqual(continued.items[0].blocks, [
    { kind: 'points', points: ['确认范围'] },
    { kind: 'code', lang: '', code: 'code line' },
  ]);

  // 标记模式不受影响：条目体可以多段——哪怕声明了整组默认图标、方括号留空（提示词教的写法）
  const marked = parseItemList('[] 标题\n第一段。\n\n第二段。\n\n[none] 第二条\n说明', 'icon=check');
  assert.equal(marked.items.length, 2, '标记模式下空行分段仍是同一条的多段说明');
  assert.deepEqual(
    marked.items.map(item => item.iconToken),
    [null, 'none'],
    '[] 回落整组默认图标，[none] 显式退出',
  );
  assert.deepEqual(
    marked.items[0].blocks.map(block => block.kind),
    ['paragraph', 'paragraph'],
  );
}

{
  // 标记模式下：首个条目之前只有一段 → 仍是导语（不误判成条目）
  const parsed = parseItemList('执行结果如下：\n[check] 任务一\n完成\n\n[check] 任务二\n失败');
  assert.deepEqual(parsed.lead, ['执行结果如下：']);
  assert.deepEqual(
    parsed.items.map(item => item.title),
    ['任务一', '任务二'],
  );
  assert.deepEqual(parsed.items[1].blocks, [{ kind: 'paragraph', lines: ['失败'] }]);
}

{
  // 换行与不可见字符：CRLF / BOM / 行尾空白
  const crlf = parseItemList(BOM + '[check] 标题  \r\n说明\r\n\r\n[key] 第二条\r\n');
  assert.equal(crlf.items.length, 2);
  assert.equal(crlf.items[0].title, '标题', '行尾空白被剥掉');
  assert.deepEqual(crlf.items[0].blocks, [{ kind: 'paragraph', lines: ['说明'] }]);
  assert.deepEqual(crlf.lead, [], 'BOM 不会在导语里留下一个空条目');
}

{
  // 上限：条目超限丢弃并计数；源码 / 单行超长截断并留痕
  const many = parseItemList(Array.from({ length: 60 }, (_, i) => `[check] 第 ${i} 条`).join('\n'));
  assert.equal(many.items.length, 50, '条目数软截断到 50');
  assert.equal(many.hiddenCount, 10, '被丢弃的条数留痕');
  assert.equal(many.items[49].title, '第 49 条');
  assert.equal(many.truncated, false, '条目超限不算内容截断');

  const longLine = parseItemList(`[check] 标题\n${'长'.repeat(2500)}`);
  assert.equal(longLine.items[0].blocks[0].lines[0].length, 2001, '说明行截断到上限 + 省略号');
  assert.equal(longLine.truncated, true);

  const longTitle = parseItemList(`[check] ${'题'.repeat(300)}`);
  assert.equal(longTitle.items[0].title.length, 201, '标题截断到上限 + 省略号');
  assert.equal(longTitle.truncated, true);

  const huge = parseItemList(`[check] 标题\n${'x'.repeat(25_000)}`);
  assert.equal(huge.truncated, true, '源码超过 20K 字符被截断');

  const longCode = parseItemList(`[check] 标题\n    ${'c'.repeat(5000)}`);
  assert.equal(longCode.items[0].blocks[0].code.length, 4001, '代码块截断到上限 + 省略号');
  assert.equal(longCode.truncated, true);

  // 任何输入都不抛出
  for (const weird of ['', '   ', '\n\n', null, undefined, 42, '[]', '[check]', '[check]\n\n\n']) {
    assert.doesNotThrow(() => parseItemList(weird, 'numbered'));
  }
  assert.equal(parseItemList('').items.length, 0);
  assert.equal(parseItemList('   \n\n').items.length, 0);
  assert.equal(parseItemList('[check]\n\n').items.length, 1, '只有图标没有内容的条目保留在解析结果里（构建时剔除）');
}

// ==================== 5. 构建器 ====================

{
  // plain（steps）：图标栏 + 正文两列
  const html = buildItemListBlock(STEPS_SOURCE, plainDeps);
  assert.ok(html !== null);
  assert.ok(html.startsWith('<div class="component-block component-items-block" data-layout="plain"'));
  assert.equal(count(html, 'class="items-item has-gutter"'), 2);
  assert.equal(count(html, 'class="items-item'), 2, '条目数与解析一致');
  assert.ok(html.includes('<ul class="items-list">'), '未编号时是无序列表');
  assert.ok(html.includes('style="--items-gutter:18px"'), '只有图标：图标栏 = 图标槽宽');
  assert.ok(html.includes('<div class="items-title">第一步：安装连接器</div>'));
  assert.ok(html.includes('<strong>时候不启动 Docker</strong>'), '说明走行内 Markdown');
  assert.ok(html.includes('<ul class="items-points"><li>要点一</li><li>要点二</li></ul>'));
  assert.ok(
    html.includes('<pre class="items-code"><code>installation_id = inst_A_001\nconnector_id    = claude-code</code></pre>'),
    '未注入代码块构建器时用全量转义的 pre',
  );
  assert.ok(html.includes('data-tone="good"'), 'check 自带 good 色调');
  assert.equal(count(html, 'component-save-btn'), 1, '恰一个保存按钮');
  assert.ok(!html.includes('items-note'), '未超限不留痕');
  assert.ok(!html.includes('data-tone="neutral"'), '中性色调不落属性');

  // DOM 契约（JSDOM）：图标栏在正文之前、对辅助技术隐藏、SVG 在图标栏里
  const doc = new JSDOM(`<div class="message-content">${html}</div>`).window.document;
  const items = [...doc.querySelectorAll('.component-items-block > .items-list > .items-item')];
  assert.equal(items.length, 2);
  for (const item of items) {
    const [gutter, body] = item.children;
    assert.ok(gutter.classList.contains('items-gutter') && gutter.getAttribute('aria-hidden') === 'true');
    assert.ok(body.classList.contains('items-body'));
    assert.ok(gutter.querySelector('svg.items-icon'), '图标是内联 SVG');
  }
  assert.ok(items[0].querySelector('.items-title').textContent.includes('第一步'));
  assert.equal(items[1].querySelectorAll('.items-points > li').length, 2);
}

{
  // card（cards）：同一份源码，只是布局属性不同
  const html = buildItemListBlock(STEPS_SOURCE, cardDeps);
  assert.ok(html.includes('data-layout="card"'));
  assert.ok(!html.includes('data-layout="plain"'));
  // 非法布局值收敛成 plain（data-* 只可能是受控枚举）
  const wild = buildItemListBlock('[check] A', { layout: 'card" onclick="alert(1)', renderInline: inline });
  assert.ok(wild.includes('data-layout="plain"'));
  assert.ok(!wild.includes('onclick'));
}

{
  // 编号：序号槽、起始序号、位数
  const numbered = buildItemListBlock('[none] 甲\n[none] 乙', { ...plainDeps, info: 'numbered' });
  assert.ok(numbered.includes('<ol class="items-list">'));
  assert.ok(numbered.includes('<span class="items-num">1.</span>'));
  assert.ok(numbered.includes('<span class="items-num">2.</span>'));
  assert.ok(numbered.includes('style="--items-gutter:0.9em"'), '无图标时图标栏 = 序号槽宽');
  assert.ok(numbered.includes('class="items-item has-gutter"'));
  assert.ok(!numbered.includes('class="items-icon'), '没有图标就没有条目图标（保存按钮的图标另算）');
  assert.ok(!numbered.includes(' start="'), '从 1 开始不写 start 属性');

  const started = buildItemListBlock('[none] 甲\n[none] 乙', { ...plainDeps, info: 'numbered start=3' });
  assert.ok(started.includes('<ol class="items-list" start="3">'));
  assert.ok(started.includes('<span class="items-num">3.</span>') && started.includes('<span class="items-num">4.</span>'));

  // 图标 + 编号：图标槽 + 间距 + 序号槽；两位数序号槽更宽
  const both = buildItemListBlock('[check] 甲\n[key] 乙', { ...plainDeps, info: 'numbered' });
  assert.ok(both.includes('style="--items-gutter:calc(18px + 8px + 0.9em)"'));
  const eleven = buildItemListBlock(
    Array.from({ length: 11 }, () => '[check] 标题').join('\n'),
    { ...plainDeps, info: 'numbered' },
  );
  assert.ok(eleven.includes('style="--items-gutter:calc(18px + 8px + 1.45em)"'), '两位数序号槽按位数放宽');
  assert.ok(eleven.includes('<span class="items-num">11.</span>'));

  // 既无图标也无编号：单列，没有图标栏
  const bare = buildItemListBlock('[none] 标题\n说明', plainDeps);
  assert.ok(bare.includes('<li class="items-item">'));
  assert.equal(bare.includes('items-gutter'), false);
  assert.equal(bare.includes('style='), false, '单列布局不写列宽变量');
}

{
  // 色调：单条显式 > 整组默认 > 图标自带
  const html = buildItemListBlock(
    '[check:neutral] 甲\n[shield:bad] 乙\n[check] 丙\n[target] 丁\n[none] 戊',
    plainDeps,
  );
  const tonesOf = source => {
    const doc = new JSDOM(`<div>${source}</div>`).window.document;
    return [...doc.querySelectorAll('.items-item')].map(item => item.getAttribute('data-tone'));
  };
  assert.deepEqual(tonesOf(html), [null, 'bad', 'good', null, null]);

  const groupTone = buildItemListBlock('[check] 甲\n[target] 乙\n[shield:info] 丙', {
    ...plainDeps,
    info: 'tone=warn',
  });
  assert.deepEqual(tonesOf(groupTone), ['warn', 'warn', 'info'], '整组默认色调被单条显式覆盖');
  assert.ok(groupTone.includes('data-layout="plain" data-tone="warn"'), '整组色调落到根节点');
  assert.equal(count(groupTone, 'data-tone="warn"'), 3, '根节点 + 两个条目');

  const neutralGroup = buildItemListBlock('[check] 甲', { ...plainDeps, info: 'tone=neutral' });
  assert.ok(!neutralGroup.includes('data-tone="neutral"'), '中性整组色调不落根节点');
  assert.deepEqual(tonesOf(neutralGroup), [null]);
}

{
  // 整组默认图标：漏写方括号 / [] 的条目都用它；[none] 单条退出
  const html = buildItemListBlock('[] 标题一\n说明一\n\n[] 标题二\n\n[none] 标题三', {
    ...plainDeps,
    info: 'icon=check numbered',
  });
  const doc = new JSDOM(`<div>${html}</div>`).window.document;
  const items = [...doc.querySelectorAll('.items-item')];
  assert.equal(items.length, 3);
  assert.ok(items[0].querySelector('svg.items-icon'), '[] 的条目拿到整组默认图标');
  assert.ok(items[1].querySelector('svg.items-icon'), '[] 回落整组默认图标');
  assert.equal(items[2].querySelector('svg'), null, '[none] 不画图标');
  assert.ok(items[2].querySelector('.items-icon-empty'), '[none] 保留空槽位，标题左缘对齐');
  assert.ok(html.includes('style="--items-gutter:calc(18px + 8px + 0.9em)"'));

  // 漏写方括号的整段（兜底分段）同样拿到整组默认图标与编号
  const unmarked = buildItemListBlock('标题一\n说明一\n\n标题二\n说明二', {
    ...plainDeps,
    info: 'icon=check numbered',
  });
  assert.equal(count(unmarked, 'svg class="items-icon"'), 2, '兜底分段的每个条目都有默认图标');
  assert.ok(unmarked.includes('<span class="items-num">2.</span>'));

  // 认不出的图标名 → 中性圆点，不显示原始 token
  const fallback = buildItemListBlock('[rocketship] 标题\n<hello>', plainDeps);
  assert.ok(fallback.includes('items-icon-fallback'));
  assert.equal(fallback.includes('class="items-icon"'), false, '条目槽位里没有图标 SVG');
  assert.equal(fallback.includes('rocketship'), false);
  assert.ok(fallback.includes('style="--items-gutter:18px"'), '圆点占位与图标同宽，列宽不变');
}

{
  // 导语
  const html = buildItemListBlock('安装之前请先确认：\n需要 Node 20+。\n\n[check] 已安装', plainDeps);
  assert.ok(html.includes('<div class="items-lead"><p>安装之前请先确认：<br>需要 Node 20+。</p></div>'));
  assert.ok(html.indexOf('items-lead') < html.indexOf('items-list'), '导语在列表之前');
}

{
  // XSS：标题 / 说明 / 要点里的原始 HTML 与危险协议链接
  const xss = buildItemListBlock(
    [
      '[check] <img src=x onerror=alert(1)> **粗体**',
      '<script>alert(2)</script>',
      '[x](javascript:alert(3)) [ok](https://example.com?a=1&b=2)',
      '- <svg onload=alert(4)>',
      '    <b>code</b>',
    ].join('\n'),
    plainDeps,
  );
  assert.ok(xss.includes('&lt;img src=x onerror=alert(1)&gt; <strong>粗体</strong>'));
  assert.ok(xss.includes('&lt;script&gt;alert(2)&lt;/script&gt;'));
  assert.equal(xss.includes('<script>'), false);
  assert.equal(xss.includes('<img'), false);
  assert.equal(xss.includes('href="javascript:'), false, 'javascript: 链接被协议校验拒绝');
  assert.ok(xss.includes('[x](javascript:alert(3))'), '被拒绝的链接原文保留为纯文本');
  assert.ok(xss.includes('<a href="https://example.com?a=1&amp;b=2">ok</a>'));
  assert.equal(xss.includes('<svg onload'), false);
  assert.equal(count(xss, 'class="items-icon"'), 1, '只有宿主的那个条目图标 SVG');
  assert.equal(count(xss, 'class="component-save-icon"'), 1, '保存按钮的图标也是宿主写死的 SVG');
  assert.ok(xss.includes('<code>&lt;b&gt;code&lt;/b&gt;</code>'), '代码全量转义');

  // 属性注入：色调 / 图标 token 带引号也进不了标记位置
  const injected = buildItemListBlock('[check:good" onclick="alert(1)] 标题\n[check] 正常', plainDeps);
  assert.equal(injected.includes('onclick="alert'), false);
  const toneValues = [...injected.matchAll(/data-tone="([^"]*)"/g)].map(match => match[1]);
  assert.ok(toneValues.every(tone => ITEM_TONES.includes(tone)), 'data-tone 只可能是受控枚举');

  // 宿主回调抛异常 / 返回非字符串：回落全量转义，不中断整条消息
  const throwing = buildItemListBlock('[check] <b>标题</b>\n说明\n    code', {
    layout: 'plain',
    renderInline: () => {
      throw new Error('boom');
    },
    renderCode: () => 42,
  });
  assert.ok(throwing.includes('&lt;b&gt;标题&lt;/b&gt;'));
  assert.ok(throwing.includes('<pre class="items-code"><code>code</code></pre>'));

  const noCallback = buildItemListBlock('[check] 标题', { layout: 'plain' });
  assert.ok(noCallback.includes('items-title">标题</div>'), '未注入行内渲染器时纯文本照常渲染');
}

{
  // 宿主注入的代码块构建器：语言名与代码原样送达
  const calls = [];
  const html = buildItemListBlock('[check] 标题\n    ```ts\n    const a = 1;\n    ```', {
    layout: 'plain',
    renderInline: inline,
    renderCode: (lang, code) => {
      calls.push([lang, code]);
      return `<div data-code="${lang}">${code}</div>`;
    },
  });
  assert.deepEqual(calls, [['ts', 'const a = 1;']]);
  assert.ok(html.includes('<div data-code="ts">const a = 1;</div>'));
}

{
  // 空条目剔除后序号连续；全空返回 null
  const html = buildItemListBlock('[check] 甲\n[check]\n\n[key] 乙', { ...plainDeps, info: 'numbered' });
  assert.equal(count(html, 'class="items-item'), 2, '无标题无内容的条目被剔除');
  assert.ok(html.includes('<span class="items-num">1.</span>') && html.includes('<span class="items-num">2.</span>'));

  for (const empty of ['', '   ', '\n\n', '[check]\n\n\n']) {
    assert.equal(buildItemListBlock(empty, plainDeps), null, `空内容（${JSON.stringify(empty)}）返回 null`);
  }
}

{
  // 超限留痕（走 i18n）
  const many = buildItemListBlock(
    Array.from({ length: 60 }, (_, i) => `[check] 第 ${i} 条`).join('\n'),
    plainDeps,
  );
  assert.equal(count(many, 'class="items-item'), 50);
  assert.ok(many.includes('<div class="items-note">还有 10 条未显示</div>'));
  assert.ok(many.indexOf('items-note') > many.indexOf('</ul>'), '留痕在列表之后');

  const truncated = buildItemListBlock(`[check] ${'题'.repeat(300)}`, plainDeps);
  assert.ok(truncated.includes('内容过长，已截断显示'));
  assert.equal(count(truncated, 'items-note'), 1);
}

// ==================== 6. markdown 渲染器集成 ====================

{
  const html = markdownRenderer.renderMessage(`前文\n\n${fenceOf('steps numbered', '[check] 标题\n说明')}\n\n后文`);
  assert.ok(html.includes('component-items-block'));
  assert.ok(html.includes('data-layout="plain"'));
  assert.ok(html.includes('<ol class="items-list">'));
  assert.ok(html.includes('<span class="items-num">1.</span>'), 'info string 里的参数生效');
  assert.ok(html.includes('<p>前文</p>') && html.includes('<p>后文</p>'), '前后正文不受影响');
  assert.equal(count(html, 'component-save-btn'), 1, '恰一个保存按钮');
  assert.equal(html.includes('code-block-wrapper'), false, '成功渲染时不残留代码块');

  const card = markdownRenderer.renderMessage(fenceOf('cards', '[check] 标题\n说明'));
  assert.ok(card.includes('data-layout="card"'));

  // 单数别名同样可渲染
  assert.ok(markdownRenderer.renderMessage(fenceOf('step', '[check] A')).includes('data-layout="plain"'));
  assert.ok(markdownRenderer.renderMessage(fenceOf('card', '[check] A')).includes('data-layout="card"'));

  // 条目内的缩进代码：复用正文代码块（语言高亮 + 复制按钮）
  const withCode = markdownRenderer.renderMessage(
    fenceOf('steps', '[check] 运行脚本\n    ```bash\n    npm install\n    ```\n\n[key] 第二步\n说明'),
  );
  assert.ok(withCode.includes('component-items-block'));
  assert.equal(count(withCode, 'code-block-wrapper'), 1);
  assert.ok(withCode.includes('language-bash'), '包了一层围栏的代码按语言高亮');
  assert.ok(withCode.includes('code-copy-btn'), '代码块带复制按钮');
  assert.ok(withCode.includes('npm install'));
  assert.equal(count(withCode, 'component-save-btn'), 1, '保存按钮不会被代码块复制按钮顶替');
  assert.equal(count(withCode, 'class="items-item'), 2, '代码行里的 ``` 不会把后一个条目切走');

  // 无语言提示的缩进代码：普通代码块
  const plainCode = markdownRenderer.renderMessage(fenceOf('steps', '[check] 标题\n    a = 1'));
  assert.ok(plainCode.includes('code-block-wrapper'));
  assert.ok(plainCode.includes('class="code-lang-label">CODE</span>'));

  // 完整参考图形态
  const reference = markdownRenderer.renderMessage(fenceOf('steps', STEPS_SOURCE));
  assert.ok(reference.includes('第一步：安装连接器') && reference.includes('第二步：配置自己的 API Key'));
  assert.ok(reference.includes('<strong>时候不启动 Docker</strong>'));
}

{
  // 降级：没有任何可见条目 → 普通代码块（源码可见）
  const empty = markdownRenderer.renderMessage(fenceOf('steps', '   '));
  assert.ok(empty.includes('code-block-wrapper'));
  assert.ok(empty.includes('class="code-lang-label">STEPS</span>'));

  // 开关关闭 → 普通代码块（与其余富组件同口径）
  const disabled = markdownRenderer.renderMessage(fenceOf('steps', '[check] 标题'), {
    enableRichCharts: false,
  });
  assert.ok(disabled.includes('code-block-wrapper'));
  assert.equal(disabled.includes('component-items-block'), false);

  // 关闭高亮时条目内代码不抛出
  const noHighlight = markdownRenderer.renderMessage(fenceOf('steps', '[check] 标题\n    ```js\n    const a = 1;\n    ```'), {
    enableCodeHighlight: false,
  });
  assert.ok(noHighlight.includes('component-items-block') && noHighlight.includes('code-block-wrapper'));
  assert.equal(noHighlight.includes('hljs language-js'), false);

  // 缩进在列表里的围栏（markdown-it 会按围栏缩进去缩进内容）
  const nested = markdownRenderer.renderMessage(`- 说明\n\n  ${FENCE}steps\n  [check] 标题\n  说明\n  ${FENCE}`);
  assert.ok(nested.includes('component-items-block'));
  assert.ok(nested.includes('items-title">标题</div>'));

  // 不被 wrapTables / 表格工具栏波及
  const tableAfter = markdownRenderer.renderMessage(`${fenceOf('cards', '[check] A')}\n\n| a | b |\n| --- | --- |\n| 1 | 2 |`);
  assert.equal(count(tableAfter, 'class="table-block"'), 1, '只有 Markdown 表格被工具栏包裹');
  assert.equal(count(tableAfter, 'component-items-block'), 1);
}

{
  // 流式稳定边界：条目组以围栏承载，闭合即冻结、未闭合留在活动尾部
  const closed = fenceOf('steps numbered', '[check] 标题\n说明');
  assert.equal(findStableBoundary(`文本\n\n${closed}`), `文本\n\n${closed}`.length, '围栏闭合行行尾即冻结点');
  assert.equal(findStableBoundary(`${FENCE}steps\n[check] 标题`), 0, '未闭合围栏不冻结');
  // 代码行里缩进的 ``` 不是闭合围栏
  const inner = fenceOf('steps', '[check] 标题\n    ```js\n    const a = 1;\n    ```');
  assert.equal(findStableBoundary(inner), inner.length);
  assert.equal(findStableBoundary(`${FENCE}steps\n[check] 标题\n    \`\`\`js\n    const a = 1;`), 0);
}

// ==================== 7. 静态样式断言 ====================

{
  const css = readFileSync(
    path.resolve('entrypoints/sidepanel/components/chat/chat-message-list.css'),
    'utf8',
  );

  // 有图标 / 序号时是两列网格，列宽取构建器写入的变量；正文列可收缩（长串不撑破）
  assert.match(
    css,
    /\.component-items-block \.items-item\.has-gutter\s*\{[^}]*grid-template-columns:\s*var\(--items-gutter,\s*0px\)\s*minmax\(0,\s*1fr\)/,
    '条目 = 图标栏 + 正文两列网格',
  );
  assert.match(css, /\.component-items-block \.items-list\s*\{[^}]*list-style:\s*none/, '外层列表去标记');
  assert.match(css, /\.component-items-block \.items-icon\s*\{[^}]*width:\s*18px;[^}]*height:\s*18px/, '图标槽 18px（与构建器的 ICON_SLOT_PX 对齐）');
  assert.match(css, /\.component-items-block \.items-gutter\s*\{[^}]*gap:\s*8px/, '图标与序号间距 8px（与构建器的 NUMBER_GAP_PX 对齐）');
  assert.match(css, /\.component-items-block \.items-icon-fallback::before\s*\{[^}]*border-radius:\s*50%/, '认不出的图标 = 中性圆点');

  // plain：无边框正文排版；保存按钮是右上角浮标（不占行、平时不显现）
  assert.match(css, /\.component-items-block\[data-layout="plain"\]\s*\{[^}]*border-color:\s*transparent/, 'plain 无边框');
  assert.match(css, /\.component-items-block\[data-layout="plain"\]\s*\{[^}]*padding:\s*0/, 'plain 无内边距');
  assert.match(
    css,
    /\.component-items-block\[data-layout="plain"\] > \.component-block-actions--float\s*\{[^}]*top:\s*-9px[^}]*right:\s*0/,
    'plain 的浮标落在首行右端上方的留白里（没有边框可骑）',
  );

  // 保存按钮的浮标契约（全体富组件共用）：骑在容器右上角、不占行、不遮内容
  assert.match(
    css,
    /\.component-block-actions--float\s*\{[^}]*position:\s*absolute[^}]*top:\s*-9px[^}]*right:\s*6px/,
    '浮标绝对定位、骑在容器右上角的边框上',
  );
  assert.match(css, /\.component-block-actions--float\s*\{[^}]*opacity:\s*0\.5/, '浮标默认低调常驻（完全隐藏会挡住标题）');
  assert.match(
    css,
    /\.component-block:hover > \.component-block-actions--float,[^}]*\.component-block-actions--float:focus-within\s*\{[^}]*opacity:\s*1/,
    '悬停容器 / 聚焦按钮时浮标完全显形',
  );
  assert.match(
    css,
    /\.component-block,\s*\.stat-card-block,\s*\.component-items-block,\s*\.component-flow-block\s*\{[^}]*position:\s*relative/,
    '容器是浮标的定位上下文',
  );
  assert.match(css, /\.component-block\s*\{[^}]*overflow:\s*visible/, '容器允许浮标溢出到边框外');
  assert.match(css, /\.stat-card-block\s*\{[^}]*overflow:\s*visible/, 'stat 容器允许浮标溢出');
  assert.match(
    css,
    /\.component-table-scroll\s*\{[^}]*overflow-x:\s*auto[^}]*border-radius/,
    '表格自己承担圆角裁剪（外层放开 overflow 后表头底色不会溢出圆角）',
  );
  assert.match(
    css,
    /\.component-block-actions--float \.component-save-btn\s*\{[^}]*border-radius:\s*999px/,
    '浮标按钮是胶囊形态',
  );
  assert.match(
    css,
    /\.component-block-actions--float \.component-save-btn\s*\{[^}]*backdrop-filter:\s*blur/,
    '浮标按钮带毛玻璃底（压在边框上仍可读）',
  );
  // 标题右侧留白：浮标与标题同一行，标题再长也不能被压住
  assert.match(css, /\.component-block-title\s*\{[^}]*padding-right:\s*68px/, '标题右侧给浮标留出位置');

  // card：分隔线
  assert.match(
    css,
    /\.component-items-block\[data-layout="card"\] \.items-item\s*\+\s*\.items-item\s*\{[^}]*border-top:\s*1px solid/,
    'card 条目之间用分隔线隔开',
  );

  // 色调：图标栏按 data-tone 着色；整组色调给容器着色
  for (const tone of ['good', 'info', 'warn', 'bad']) {
    assert.match(css, new RegExp(`\\.component-items-block \\.items-item\\[data-tone="${tone}"\\] > \\.items-gutter\\s*\\{[^}]*color:\\s*#[0-9a-f]{6}`), `${tone} 条目色调着色规则在场`);
    assert.match(css, new RegExp(`\\.component-items-block\\[data-layout="card"\\]\\[data-tone="${tone}"\\]\\s*\\{[^}]*border-color:`), `${tone} 整组色调给卡片描边`);
    assert.match(css, new RegExp(`\\.component-items-block\\[data-layout="plain"\\]\\[data-tone="${tone}"\\]\\s*\\{[^}]*border-left-color:`), `${tone} 整组色调给正文左缘`);
  }
}

{
  // 保存按钮的浮标形态：覆盖容器右上角（绝对定位），不占行
  const html = buildItemListBlock('[check] 标题\n说明', plainDeps);
  assert.ok(html.includes('class="component-block-actions component-block-actions--float"'), '浮标容器在场');
  assert.ok(html.includes('class="component-save-icon"'), '按钮带图标');
  assert.ok(html.includes('<span class="component-save-label">保存</span>'), '按钮文字在独立标签里（反馈只换它）');
  assert.ok(html.includes('data-save-idle-label="保存"') && html.includes('data-save-done-label="已保存"'));
  // 浮标是容器内绝对定位的元素（由 CSS 定位），标记里不带任何定位样式
  assert.equal(html.includes('style="position'), false, '定位交给 CSS，标记不带内联定位');
  // 按钮出现在标题之前（容器内第一个子节点），但视觉上覆盖在右上角
  assert.ok(html.indexOf('component-block-actions') < html.indexOf('items-title'), '浮标标记在容器开头');
}

{
  // 反馈只换文字标签：图标必须保留（component-image-save 的 setSaveLabel）
  const html = buildItemListBlock('[check] 标题', plainDeps);
  const button = html.slice(html.indexOf('<button'), html.indexOf('</button>') + 8);
  assert.ok(button.includes('class="component-save-icon"'), '按钮内有图标');
  assert.ok(button.includes('class="component-save-label"'), '按钮内有文字标签');
}

{
  // 保存反馈的真实行为：改文案后图标必须保留（委托级回归，测的是生产函数）
  const html = buildItemListBlock('[check] 标题', plainDeps);
  const host = dom.window.document.createElement('div');
  host.innerHTML = html;
  const btn = host.querySelector('.component-save-btn');
  assert.ok(btn, '保存按钮在场');
  assert.ok(btn.querySelector('.component-save-icon'), '按钮内有图标');

  setSaveLabel(btn, '已保存');
  assert.ok(btn.querySelector('.component-save-icon'), '换文案后图标仍在');
  assert.equal(btn.querySelector('.component-save-label').textContent, '已保存');
  assert.equal(btn.textContent.trim(), '已保存', '按钮的可读文本就是标签文字');

  // 没有标签的老按钮（图表 / 图块头部）：退回改整个 textContent
  const legacy = dom.window.document.createElement('button');
  legacy.textContent = '保存';
  setSaveLabel(legacy, '已保存');
  assert.equal(legacy.textContent, '已保存');
}

console.log('[chat-ui] Item list (steps / cards): registry / icons / prompt / parser / builder / markdown integration / css passed.');
