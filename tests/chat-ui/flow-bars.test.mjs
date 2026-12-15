/**
 * 指标条（信封 bars）与卡片式流程图（```flow）回归测试
 *
 * 富组件体系的新成员，本文件覆盖两者独有的一整条链路：
 *
 *   A. bars（统一信封的新 type）：max 字段归一、列角色识别（按列名 → 按数据形态
 *      兜底）、满格推断（显式 max / 0~1 小数按 1 / 默认 100）、右侧文字、色调列
 *      （色调名与状态关键词）、越界钳制、解析不出的行、超限改判表格、XSS；
 *   B. flow（原生 DSL）：分层 / 并排 / 箭头文字 / 图注 / 方括号前缀 / 内容行分格 /
 *      小方块 / 纯文字节点 / 标题行里的 A --> B / 要点块接续、分隔线、上限留痕；
 *      构建器的层间连接（单箭头 / 逐列箭头 / 一对多分叉线 / ↓ 文字 ↓）；
 *   C. markdown 渲染器集成、流式稳定边界；
 *   D. 提示词：形式表两行、选型决策块（每条规则只在两侧组件都启用时出现）、
 *      flow 语法小节与示例、能力裁剪、恒定性；
 *   E. 静态样式断言。
 *
 * 运行：node tests/chat-ui/flow-bars.test.mjs   （或 npm run test:chat-ui）
 */

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import MarkdownIt from 'markdown-it';

const root = process.cwd();
const outfile = path.resolve('node_modules/.cache/flow-bars.mjs');
mkdirSync(path.dirname(outfile), { recursive: true });

await build({
  stdin: {
    contents: [
      "export { markdownRenderer } from './entrypoints/sidepanel/utils/chat/markdown-renderer';",
      "export { buildFlowBlock, parseFlow } from './entrypoints/sidepanel/utils/chat/rich-components/flow-diagram';",
      "export { buildEnvelopeComponentBlock } from './entrypoints/sidepanel/utils/chat/rich-components/component-blocks';",
      "export { parseRichEnvelope } from './entrypoints/sidepanel/utils/chat/rich-components/envelope';",
      "export { RICH_COMPONENTS, findRichComponentByFenceLang } from './entrypoints/sidepanel/utils/chat/rich-components/registry';",
      "export { buildRichOutputSystemPrompt } from './entrypoints/sidepanel/utils/chat/rich-components/rich-output-prompt';",
      "export { findStableBoundary } from './entrypoints/sidepanel/utils/chat/stable-boundary';",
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
  buildFlowBlock,
  parseFlow,
  buildEnvelopeComponentBlock,
  parseRichEnvelope,
  RICH_COMPONENTS,
  findRichComponentByFenceLang,
  buildRichOutputSystemPrompt,
  findStableBoundary,
  setLocale,
} = await import(pathToFileURL(outfile).href);

setLocale('zh-CN');

const inlineMd = new MarkdownIt({ html: false, linkify: true, typographer: true, breaks: true });
const flowDeps = { renderInline: text => inlineMd.renderInline(text) };
const count = (text, needle) => text.split(needle).length - 1;
const FENCE = '`'.repeat(3);
const fenceOf = (lang, body) => `${FENCE}${lang}\n${body}\n${FENCE}`;

/** 信封 JSON → 同步组件 HTML（解析失败直接让断言失败，报出原因） */
const barsOf = (columns, rows, extra = {}) => {
  const parsed = parseRichEnvelope(JSON.stringify({ type: 'bars', columns, rows, ...extra }));
  assert.ok(parsed.ok, `信封必须解析成功：${parsed.ok ? '' : parsed.error}`);
  return buildEnvelopeComponentBlock(parsed.envelope);
};

// ==================== 0. 注册表 ====================

{
  const ids = RICH_COMPONENTS.map(spec => spec.id);
  assert.ok(ids.includes('bars') && ids.includes('flow'), '两个新组件已登记');
  assert.equal(RICH_COMPONENTS.find(spec => spec.id === 'bars')?.form, 'envelope', 'bars 走统一信封');
  assert.equal(RICH_COMPONENTS.find(spec => spec.id === 'bars')?.envelopeType, 'bars');
  assert.equal(RICH_COMPONENTS.find(spec => spec.id === 'flow')?.form, 'native', 'flow 是原生 DSL 围栏');
  assert.equal(RICH_COMPONENTS.find(spec => spec.id === 'flow')?.defaultEnabled, true);
  assert.equal(findRichComponentByFenceLang('flow')?.id, 'flow');
  assert.equal(findRichComponentByFenceLang('flowchart')?.id, 'flow', 'flowchart 是兼容别名');
}

// ==================== A. bars ====================

{
  // max 字段归一：只认正数；其余类型恒为 0
  assert.equal(parseRichEnvelope('{"type":"bars","max":5,"columns":["a","b"],"rows":[[1,2]]}').envelope.max, 5);
  assert.equal(parseRichEnvelope('{"type":"bars","max":"4.5","columns":["a"],"rows":[[1]]}').envelope.max, 4.5);
  assert.equal(parseRichEnvelope('{"type":"bars","max":-3,"columns":["a"],"rows":[[1]]}').envelope.max, 0, '负数视为未声明');
  assert.equal(parseRichEnvelope('{"type":"bars","max":"abc","columns":["a"],"rows":[[1]]}').envelope.max, 0);
  assert.equal(parseRichEnvelope('{"type":"table","columns":["a"],"rows":[[1]]}').envelope.max, 0, '其他类型 max 恒为 0');

  // 参考图形态：指标 / 数值 / 结论——结论显示在右侧
  const html = barsOf(
    ['指标', '评分', '结论'],
    [
      ['长期规划倾向', 95, '典型倾向'],
      ['灵活接受变化', 45, '需要关注'],
    ],
  );
  assert.ok(html.includes('class="component-block component-bars-block"'));
  assert.equal(count(html, 'class="bar-row'), 2);
  assert.ok(html.includes('<span class="bar-label">长期规划倾向</span><span class="bar-note">典型倾向</span>'));
  assert.ok(html.includes('style="width:95.00%"'), '宽度 = 数值 / 100');
  assert.ok(html.includes('style="width:45.00%"'));
  assert.ok(html.includes('role="progressbar"'), '无障碍语义');
  assert.equal(count(html, 'component-save-btn'), 1, '恰一个保存按钮');
  assert.ok(!html.includes('style="--'), '指标条不写自定义属性');
}

{
  // 没有结论列：右侧显示数值本身；非 100 满格带满格值
  const plain = barsOf(['指标', '数值'], [
    ['速度', '85%'],
    ['稳定', 12.3],
  ]);
  assert.ok(plain.includes('<span class="bar-note">85</span>'), '百分号剥离后按数值显示');
  assert.ok(plain.includes('<span class="bar-note">12.3</span>'));

  const five = barsOf(['维度', '得分'], [['沟通', 4.2], ['执行', 5]], { max: 5 });
  assert.ok(five.includes('<span class="bar-note">4.2 / 5</span>'), '5 分制显示数值 / 满格');
  assert.ok(five.includes('style="width:84.00%"'));
  assert.ok(five.includes('style="width:100.00%"'));

  const withUnit = barsOf(['指标', '数值'], [['速度', 85]], { unit: 'ms' });
  assert.ok(withUnit.includes('<span class="bar-note">85 ms</span>'), 'unit 作为数值后缀');

  // 全部取值都是 0~1 的小数：按 1 满格（比例 / 系数写法，JSON 数字与字符串都认）
  const fraction = barsOf(['项目', '系数'], [
    ['a', 0.25],
    ['b', '0.5'],
  ]);
  assert.ok(fraction.includes('style="width:25.00%"') && fraction.includes('style="width:50.00%"'));
  assert.ok(fraction.includes('<span class="bar-note">0.25 / 1</span>'));

  // 整数 0 / 1 不是比例：仍按 100 满格
  const integers = barsOf(['项目', '数量'], [
    ['a', 1],
    ['b', 0],
  ]);
  assert.ok(integers.includes('style="width:1.00%"'), '没有小数时不按比例解释');
}

{
  // 色调列：只认列名；取值可以是色调名，也可以是状态关键词
  const toned = barsOf(
    ['指标', '数值', '评价', '色调'],
    [
      ['a', 90, '优', 'good'],
      ['b', 60, '待优化', 'warn'],
      ['c', 30, '异常', 'bad'],
      ['d', 20, '完成', null],
      ['e', 10, '进行中', '进行中'],
    ],
  );
  const tones = [...toned.matchAll(/class="bar-row[^"]*" data-tone="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(tones, ['good', 'warn', 'bad', 'info', 'info'], '色调列空值回落默认蓝，状态词「进行中」映射为 info');
  assert.ok(toned.includes('<span class="bar-note">优</span>'), '结论列照常显示');

  // 指标名叫「状态」不应被当成色调列（色调只认列名里的「色调 / 颜色 / color」语义）
  const statusLabel = barsOf(['状态', '数值'], [['正常', 80]]);
  assert.ok(statusLabel.includes('<span class="bar-label">正常</span>'), '列名「状态」仍是指标列');
}

{
  // 列名不规整：按数据形态兜底——第一个数值列是数值列，最左是指标，其余是结论
  const unlabeled = barsOf(['a', 'b', 'c'], [
    ['x', 10, 'note'],
    ['y', 20, 'note2'],
  ]);
  assert.ok(unlabeled.includes('<span class="bar-label">x</span><span class="bar-note">note</span>'));
  assert.ok(unlabeled.includes('style="width:20.00%"'));
}

{
  // 越界钳制 / 解析不出的行 / 没有数值列
  const clamped = barsOf(['指标', '数值'], [
    ['超出', 150],
    ['负数', -5],
    ['缺失', 'n/a'],
  ]);
  assert.ok(clamped.includes('style="width:100.00%"'), '超出满格钳到 100%');
  assert.ok(clamped.includes('style="width:0.00%"'), '负数钳到 0%');
  assert.equal(count(clamped, 'bar-row-empty'), 1, '解析不出的行标记为空行');
  // 没有数值列（典型是「问题 / 说明」这类纯文本清单）：不降级源码，改判为表格
  const textOnly = barsOf(
    ['问题', '说明'],
    [['自动化通道无鉴权', 'WS 客户端里检索不到任何 token/secret']],
  );
  assert.ok(textOnly.includes('component-table-block'), '没有数值列改判为表格');
  assert.equal(textOnly.includes('component-bars-block'), false, '不再尝试画指标条');
  assert.ok(textOnly.includes('自动化通道无鉴权'), '数据与顺序保留');

  // XSS
  const xss = barsOf(['指标', '数值', '结论'], [['<img src=x onerror=alert(1)>', 50, '<script>alert(2)</script>']]);
  assert.ok(xss.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.equal(xss.includes('<script>'), false);
  assert.equal(xss.includes('<img'), false);
  const injected = barsOf(['指标', '数值', '色调'], [['a', 50, 'good" onclick="alert(1)']]);
  assert.equal(injected.includes('onclick'), false, '色调值进不了属性位置');

  // 超过 20 行：改判为表格（数据不丢）
  const tooMany = barsOf(
    ['指标', '数值'],
    Array.from({ length: 21 }, (_, i) => [`指标${i}`, i]),
  );
  assert.ok(tooMany.includes('component-data-table'), '超限 bars 改判为表格');
  assert.equal(tooMany.includes('component-bars-block'), false);
}

{
  // markdown 渲染器集成：```component 信封 + type=bars
  const html = markdownRenderer.renderMessage(
    '```component\n{"type":"bars","title":"综合评价","source":"内部测评","columns":["指标","数值","结论"],"rows":[["长期规划",95,"典型倾向"]]}\n```',
  );
  assert.ok(html.includes('component-bars-block'));
  assert.ok(html.includes('component-block-title">综合评价</div>'), '信封 title 渲染为组件标题');
  assert.ok(html.includes('component-block-source'), '信封 source 渲染为来源脚注');
  assert.equal(count(html, 'component-save-btn'), 1);
  assert.equal(html.includes('code-block-wrapper'), false, '成功渲染时不残留代码块');

  // 纯文本 bars（问题 / 说明）：同样不残留代码块，改判表格且保留标题
  const textOnly = markdownRenderer.renderMessage(
    '```component\n{"type":"bars","title":"高风险项（按影响排序）","columns":["问题","说明"],"rows":[["自动化通道无鉴权","WS 客户端里检索不到任何 token/secret"]]}\n```',
  );
  assert.ok(textOnly.includes('component-table-block'), '纯文本 bars 渲染为表格');
  assert.ok(textOnly.includes('component-block-title">高风险项（按影响排序）</div>'), '标题保留');
  assert.equal(textOnly.includes('code-block-wrapper'), false, '不再降级为代码块');
}

// ==================== B. flow：解析器 ====================

/** 参考图 7 的形态：分层 + 两格内容行 + 只要底色的节点 + 一对三分叉 + 强调结果 + 图注 */
const FLOW_SOURCE = [
  'Spring Boot · 文件资源管理服务',
  '维护目录映射、来源身份、访问权限、变更规则',
  '',
  'Java UnionFS Engine',
  '三个系统共用同一套合并引擎',
  '- 路径解析与映射 | 同源目录去重',
  '- 重名冲突处理 | 读写直接转发',
  '- 缓存失效管理 | 循环依赖检测',
  '',
  '[none:info] jFUSE · Java 文件系统接口',
  '',
  'Linux | libfuse3',
  '||',
  'macOS | macFUSE',
  '||',
  'Windows | WinFsp',
  '',
  '[folder:good] 操作系统中的真实可访问挂载路径',
  '所有常规应用通过文件系统 API 访问',
  '',
  '> 图注：每一层只依赖下一层',
].join('\n');

const contentTexts = node => node.content.map(line => line.map(cell => cell.text));
const titlesOf = parsed => parsed.rows.map(row => row.nodes.map(node => node.title));

{
  const parsed = parseFlow(FLOW_SOURCE);
  assert.equal(parsed.rows.length, 5, '空行分隔出五层');
  assert.deepEqual(
    parsed.rows.map(row => row.nodes.length),
    [1, 1, 1, 3, 1],
  );
  assert.deepEqual(parsed.links, ['', '', '', ''], '没写箭头文字时全为空');
  assert.deepEqual(parsed.notes, ['图注：每一层只依赖下一层']);
  assert.equal(parsed.truncated, false);

  const [top] = parsed.rows[0].nodes;
  assert.equal(top.title, 'Spring Boot · 文件资源管理服务');
  assert.equal(top.desc, '维护目录映射、来源身份、访问权限、变更规则');
  assert.deepEqual(top.content, []);
  assert.equal(top.iconToken, null);
  assert.equal(top.toneToken, '');
  assert.equal(top.variant, 'boxed');

  assert.deepEqual(contentTexts(parsed.rows[1].nodes[0]), [
    ['路径解析与映射', '同源目录去重'],
    ['重名冲突处理', '读写直接转发'],
    ['缓存失效管理', '循环依赖检测'],
  ], '要点符号剥掉、竖线分成左右两格');

  assert.deepEqual(
    [parsed.rows[2].nodes[0].iconToken, parsed.rows[2].nodes[0].toneToken, parsed.rows[2].nodes[0].title],
    [null, 'info', 'jFUSE · Java 文件系统接口'],
    '[none:info] 只要底色、不配图标',
  );

  assert.deepEqual(titlesOf(parsed)[3], ['Linux', 'macOS', 'Windows'], '「标题 | 说明」简写拆成标题与说明');
  assert.equal(parsed.rows[3].nodes[1].desc, 'macFUSE');

  assert.deepEqual(
    [parsed.rows[4].nodes[0].iconToken, parsed.rows[4].nodes[0].toneToken],
    ['folder', 'good'],
  );
}

{
  // 方括号前缀的全部写法（每两行之间空一行 = 各自一层；最后两行同属一个节点）
  const parsed = parseFlow(
    [
      '[check] 图标',
      '',
      '## 带 Markdown 标题标记的标题',
      '',
      '[folder]\n前缀后面没写标题',
      '',
      '[good] 整个 token 是色调词',
      '',
      '[good:shield] 色调写在前面',
      '',
      '[plain] 纯文字节点',
      '',
      '[plain:bad] 纯文字 + 色调',
      '',
      '[rocketship] 认不出的图标名',
      '',
      '[可选] 没被识别的前缀按文字保留',
      '',
      '标题\n[注] 这行是内容',
    ].join('\n\n'),
  );
  const nodes = parsed.rows.map(row => row.nodes[0]);
  assert.equal(nodes[0].iconToken, 'check');
  assert.equal(nodes[0].toneToken, '', '只写图标时色调不算显式指定（节点底色不染）');
  assert.equal(nodes[1].title, '带 Markdown 标题标记的标题');
  assert.deepEqual([nodes[2].iconToken, nodes[2].title], ['folder', '前缀后面没写标题'], '标题写到了下一行也能接上');
  assert.deepEqual([nodes[3].iconToken, nodes[3].toneToken], [null, 'good']);
  assert.deepEqual([nodes[4].iconToken, nodes[4].toneToken], ['shield', 'good'], '反写 [色调:图标] 也认');
  assert.deepEqual([nodes[5].variant, nodes[5].toneToken], ['plain', '']);
  assert.deepEqual([nodes[6].variant, nodes[6].toneToken], ['plain', 'bad']);
  assert.deepEqual([nodes[7].iconToken, nodes[7].toneToken, nodes[7].title], [null, '', '认不出的图标名'], '认不出就不画图标');
  assert.equal(nodes[8].title, '[可选] 没被识别的前缀按文字保留', '方括号文字不丢');
  assert.equal(nodes[9].desc, '[注] 这行是内容', '说明行里没被识别的方括号照常保留');
}

{
  // 层间箭头文字：三种写法都归到「上一层 → 下一层」
  const labeled = parseFlow(['源目录 a', '', '源目录 b', '||', '目标目录 c', '', '--> Java 扫描、合并、创建链接', '', '结果'].join('\n'));
  assert.equal(labeled.rows.length, 3);
  assert.deepEqual(labeled.links, ['', 'Java 扫描、合并、创建链接']);

  const unicode = parseFlow(['甲', '', '↓', '', '乙', '', '↓ 两端都带箭头 ↓', '', '丙', '', '-- 单侧 -->', '', '丁'].join('\n'));
  assert.deepEqual(unicode.links, ['', '两端都带箭头', '单侧'], '纯箭头行不产生文字');

  const ignored = parseFlow(['--> 图还没开始的箭头', '', '甲', '', '乙', '', '--> 最后一个箭头没有下一层'].join('\n'));
  assert.deepEqual(ignored.links, [''], '图前 / 图后的箭头文字忽略');
}

{
  // 小方块：内容行全是「[图标] 短标签」
  const tiles = parseFlow(['目标目录 c', '- [link] A', '- [link] B', '[link:good] C'].join('\n'));
  assert.equal(tiles.rows[0].nodes[0].tiles, true, '有没有要点符号都算');
  assert.deepEqual(
    tiles.rows[0].nodes[0].content.map(line => [line[0].iconToken, line[0].toneToken, line[0].text]),
    [['link', '', 'A'], ['link', '', 'B'], ['link', 'good', 'C']],
  );

  const notTiles = parseFlow(['节点', '[link] 这是一个非常非常长的标签所以不会排成小方块', '[link] B', '[link] C'].join('\n'));
  assert.equal(notTiles.rows[0].nodes[0].tiles, false, '标签太长不排小方块');
  assert.equal(notTiles.rows[0].nodes[0].content[0][0].iconToken, 'link', '但行内图标保留');
}

{
  // 宽容写法
  // 标题行里的 A --> B --> C：拆成纵向的三层
  assert.deepEqual(titlesOf(parseFlow('输入 --> 处理 --> 输出')), [['输入'], ['处理'], ['输出']]);
  assert.deepEqual(titlesOf(parseFlow('展开来源依赖 → 识别重复来源')), [['展开来源依赖 → 识别重复来源']], 'Unicode 箭头不拆');

  // 以要点符号开头的独立块：接续上一层（模型把内容行另起了一段）
  const continued = parseFlow(['节点', '说明', '', '- 要点一', '- 要点二'].join('\n'));
  assert.equal(continued.rows.length, 1, '另起的要点块不另起一层');
  assert.deepEqual(contentTexts(continued.rows[0].nodes[0]), [['要点一'], ['要点二']]);

  // 分隔线 = 空行；并排分隔线的兼容写法
  const ruled = parseFlow(['甲', '说明', '---', '乙', '//', '丙'].join('\n'));
  assert.deepEqual(titlesOf(ruled), [['甲'], ['乙', '丙']]);
  assert.equal(ruled.rows[0].nodes[0].desc, '说明');

  // 图注的几种写法
  assert.deepEqual(parseFlow(['甲', '', '注：这是图注'].join('\n')).notes, ['这是图注']);
  assert.deepEqual(parseFlow(['甲', '', 'note: 英文图注'].join('\n')).notes, ['英文图注']);

  // 换行 / BOM / 行尾空白
  const crlf = parseFlow(`${String.fromCharCode(0xfeff)}甲  \r\n说明\r\n\r\n乙\r\n`);
  assert.deepEqual(titlesOf(crlf), [['甲'], ['乙']]);
  assert.equal(crlf.rows[0].nodes[0].desc, '说明');
}

{
  // 上限留痕 + 任何输入都不抛出
  const manyLayers = parseFlow(Array.from({ length: 13 }, (_, i) => `第 ${i} 层`).join('\n\n'));
  assert.equal(manyLayers.rows.length, 12, '层数软截断到 12');
  assert.equal(manyLayers.truncated, true);

  const wideLayer = parseFlow(['一', '||', '二', '||', '三', '||', '四', '||', '五', '||', '六', '||', '七'].join('\n'));
  assert.equal(wideLayer.rows[0].nodes.length, 6, '单层节点数软截断到 6');
  assert.equal(wideLayer.truncated, true);

  const longNode = parseFlow(`标题\n${'长'.repeat(400)}\n${Array.from({ length: 20 }, (_, i) => `- 第 ${i} 行`).join('\n')}`);
  assert.equal(longNode.rows[0].nodes[0].desc.length, 301, '说明截断到上限 + 省略号');
  assert.equal(longNode.rows[0].nodes[0].content.length, 12, '内容行截断到 12 行');

  for (const weird of ['', '   ', '\n\n', null, undefined, 42, '-->', '||', '> 只有图注']) {
    assert.doesNotThrow(() => parseFlow(weird));
  }
  assert.equal(parseFlow('').rows.length, 0);
  assert.equal(parseFlow('   \n\n').rows.length, 0);
  assert.equal(parseFlow('-->\n||').rows.length, 0, '只有箭头与并排线时没有节点');
  assert.deepEqual(parseFlow('> 只有图注').notes, ['只有图注']);
  assert.equal(parseFlow(42).rows.length, 1, '非字符串输入也不会炸');
}

// ==================== B. flow：构建器 ====================

{
  const html = buildFlowBlock(FLOW_SOURCE, flowDeps);
  assert.ok(html !== null);
  assert.ok(html.startsWith('<div class="component-block component-flow-block">'));
  assert.equal(count(html, 'class="flow-row"'), 5);
  // 列数走 data-cols 的静态规则，不写内联样式
  assert.deepEqual([...html.matchAll(/class="flow-row" data-cols="(\d)"/g)].map(match => Number(match[1])), [1, 1, 1, 3, 1]);
  assert.equal(html.includes('style="'), false, '流程图不写任何内联样式');

  // 层间连接：1→1 单箭头；1→3 分叉线；3→1 回到单箭头
  assert.equal(count(html, 'class="flow-link-row" data-cols="1"'), 3, '三支单箭头');
  assert.equal(count(html, 'class="flow-arrow"'), 3, '分叉线不用箭头，其余每列一支');
  assert.equal(count(html, 'class="flow-tree" data-cols="3"'), 1, '上层 1 个、下层 3 个 → 分叉线');
  assert.equal(count(html, 'flow-tree-drop"></span>'), 3, '每列一条下垂线');
  assert.equal((html.match(/<div class="flow-link(?: is-tree)?">/g) || []).length, 4, '五层之间四个连接');

  // 节点内容
  assert.ok(html.includes('<div class="flow-node-title">Spring Boot · 文件资源管理服务</div>'));
  assert.ok(html.includes('<div class="flow-node-desc">维护目录映射、来源身份、访问权限、变更规则</div>'));
  assert.equal(count(html, 'class="flow-line" data-cells="2"'), 3, '两格内容行带格数标记');
  assert.ok(html.includes('<span class="flow-cell">路径解析与映射</span><span class="flow-cell">同源目录去重</span>'));
  assert.equal(count(html, '<span class="flow-node-icon'), 1, '只有写了图标的节点有图标');
  assert.ok(html.includes('data-variant="boxed" data-tone="info"'), '只要底色的节点');
  assert.ok(html.includes('data-variant="boxed" data-tone="good"'), '强调结果的节点');
  assert.equal(count(html, 'data-tone="info"'), 1, '没显式指定色调的节点不落 data-tone');
  assert.ok(html.includes('<div class="flow-notes"><p>图注：每一层只依赖下一层</p></div>'));
  assert.equal(count(html, 'component-save-btn'), 1);

  // DOM 契约（JSDOM）：每个连接都夹在两层之间
  const doc = new JSDOM(`<div class="message-content">${html}</div>`).window.document;
  const sequence = [...doc.querySelector('.flow-canvas').children].map(child => child.classList.contains('flow-row') ? 'row' : child.classList.contains('flow-link') ? 'link' : 'notes');
  assert.deepEqual(sequence, ['row', 'link', 'row', 'link', 'row', 'link', 'row', 'link', 'row', 'notes']);
}

{
  // 并排两列：逐列两支箭头；带文字的单列连接是「↓ 文字 ↓」
  const branch = buildFlowBlock(
    ['Agent 内容分析', '', '网页高视觉路线', 'Frontend Slides', '||', '原生可编辑路线', 'PptxGenJS', '', '统一预览与检查'].join('\n'),
    flowDeps,
  );
  assert.equal(count(branch, 'class="flow-link-row" data-cols="2"'), 1, '1→2 逐列两支箭头');
  assert.equal(count(branch, 'class="flow-link-row" data-cols="1"'), 1, '2→1 单箭头');
  assert.equal(count(branch, 'class="flow-arrow"'), 3);
  assert.equal(branch.includes('flow-tree'), false, '两个分支不用分叉线');

  const labeled = buildFlowBlock(['源目录', '', '目标目录', '', '--> Java 扫描、合并、创建链接', '', '结果'].join('\n'), flowDeps);
  assert.equal(count(labeled, 'class="flow-arrow"'), 3, '无文字的单箭头 1 支 +「↓ 文字 ↓」两端各一支');
  assert.ok(labeled.includes('<span class="flow-link-label">Java 扫描、合并、创建链接</span>'));
  assert.equal(count(labeled, 'flow-link-label'), 1, '没有文字的连接不输出标签元素');

  const labeledTree = buildFlowBlock(['父', '', '--> 按平台拆分', '', '甲', '||', '乙', '||', '丙'].join('\n'), flowDeps);
  assert.ok(labeledTree.includes('flow-link-label">按平台拆分</div><div class="flow-tree"'), '分叉线的文字在分叉线上方');

  // 小方块 / 纯文字节点
  const tiles = buildFlowBlock(['目标目录', '- [link] A', '- [link] B', '- [link] C'].join('\n'), flowDeps);
  assert.equal(count(tiles, '<span class="flow-tile">'), 3);
  assert.equal(count(tiles, '<span class="flow-tile-icon'), 3);
  assert.equal(tiles.includes('flow-line'), false, '小方块模式不输出内容行');

  const plain = buildFlowBlock('[plain] 目录 a', flowDeps);
  assert.ok(plain.includes('class="flow-node flow-node-plain" data-variant="plain"'));

  // 标题行里的 A --> B：三层纵向
  const chained = buildFlowBlock('输入 --> 处理 --> 输出', flowDeps);
  assert.equal(count(chained, 'class="flow-row" data-cols="1"'), 3);
}

{
  // 安全与兜底
  const xss = buildFlowBlock(
    ['<img src=x onerror=alert(1)> **粗体**', '<script>alert(2)</script> [x](javascript:alert(3))', '- <b>cell</b>'].join('\n'),
    flowDeps,
  );
  assert.ok(xss.includes('&lt;img src=x onerror=alert(1)&gt; <strong>粗体</strong>'));
  assert.equal(xss.includes('<script>'), false);
  assert.equal(xss.includes('<img'), false);
  assert.equal(xss.includes('href="javascript:'), false);
  assert.equal(xss.includes('<b>cell</b>'), false, '单元格文字全量走行内渲染（原始 HTML 被转义）');

  const injected = buildFlowBlock('[good" onclick="alert(1)] 标题', flowDeps);
  // 不是图标名形状的方括号按标题文字保留，但已被转义：进不了任何属性位置
  assert.equal(injected.includes('onclick="'), false, '没有未转义的事件属性');
  assert.ok(injected.includes('onclick=&quot;alert(1)'), '恶意 token 以转义文本呈现');
  const tones = [...injected.matchAll(/data-tone="([^"]*)"/g)].map(match => match[1]);
  assert.ok(tones.every(tone => ['good', 'info', 'warn', 'bad', 'neutral'].includes(tone)), 'data-tone 只可能是受控枚举');

  const throwing = buildFlowBlock('标题\n说明', {
    renderInline: () => {
      throw new Error('boom');
    },
  });
  assert.ok(throwing.includes('flow-node-title">标题</div>'), '宿主回调抛异常时纯文本照常渲染');

  const truncated = buildFlowBlock(Array.from({ length: 13 }, (_, i) => `第 ${i} 层`).join('\n\n'), flowDeps);
  assert.ok(truncated.includes('内容过长，已截断显示'));

  for (const empty of ['', '   ', '\n\n', '-->\n||']) {
    assert.equal(buildFlowBlock(empty, flowDeps), null, `空内容（${JSON.stringify(empty)}）返回 null`);
  }
}

// ==================== C. markdown 渲染器集成 ====================

{
  const html = markdownRenderer.renderMessage(`前文\n\n${fenceOf('flow', '甲\n说明\n\n乙')}\n\n后文`);
  assert.ok(html.includes('component-flow-block'));
  assert.ok(html.includes('<p>前文</p>') && html.includes('<p>后文</p>'));
  assert.equal(count(html, 'component-save-btn'), 1);
  assert.equal(html.includes('code-block-wrapper'), false);

  assert.ok(markdownRenderer.renderMessage(fenceOf('flowchart', '甲\n\n乙')).includes('component-flow-block'), 'flowchart 别名同样可渲染');

  const empty = markdownRenderer.renderMessage(fenceOf('flow', '   '));
  assert.ok(empty.includes('code-block-wrapper') && empty.includes('class="code-lang-label">FLOW</span>'), '空围栏降级为代码块');

  const disabled = markdownRenderer.renderMessage(fenceOf('flow', '甲'), { enableRichCharts: false });
  assert.ok(disabled.includes('code-block-wrapper'));
  assert.equal(disabled.includes('component-flow-block'), false);

  // 流式稳定边界：以围栏承载，闭合即冻结、未闭合留在活动尾部
  const closed = fenceOf('flow', '甲\n\n乙');
  assert.equal(findStableBoundary(`文本\n\n${closed}`), `文本\n\n${closed}`.length);
  assert.equal(findStableBoundary(`${FENCE}flow\n甲`), 0);
}

// ==================== D. 提示词：选型 ====================

/** 取出 <selection> 小节里的规则名（「- 甲 与 乙：」的「甲 与 乙」） */
const selectionOf = text => {
  const start = text.indexOf('<selection>');
  const end = text.indexOf('</selection>');
  return start < 0 ? '' : text.slice(start, end);
};
const ruleNames = text => [...selectionOf(text).matchAll(/^- ([^：\n]+)：/gm)].map(match => match[1]);

{
  const prompt = buildRichOutputSystemPrompt();
  assert.ok(prompt.includes('| `component` · `bars` |'), 'bars 形式表行在场');
  assert.ok(prompt.includes('| `flow` 围栏 |'), 'flow 形式表行在场');
  assert.ok(prompt.includes('```flow'), 'flow 示例在场');
  assert.ok(prompt.includes('写一行「||」'), '并排写法在场');
  assert.ok(prompt.includes('容易混淆时按这几条选'), '选型决策块在场');
  // 六条规则全部在场
  assert.deepEqual(ruleNames(prompt), [
    'steps / cards 与 flow',
    'flow 与 mermaid',
    'steps 与 timeline',
    'bars 与 chart',
    'bars 与 stat',
    'cards 与 table',
  ]);
  // 决策块紧跟形式表（选型信息与形式表相邻，不必跨区对齐）
  assert.ok(prompt.indexOf('</forms>') < prompt.indexOf('<selection>'));
  assert.ok(prompt.indexOf('</selection>') < prompt.indexOf('<data-integrity>'));

  // 适用场景互斥：形近组件不再共用一句笼统的场景描述
  assert.ok(prompt.includes('判断分支、多对多依赖、环路、因果链'), 'mermaid 的场景限定为复杂连线');
  assert.equal(prompt.includes('| 流程、依赖、因果、层级关系图 |'), false, 'mermaid 不再笼统地写「流程」');
  assert.ok(prompt.includes('带状态 / 耗时、需要跟踪进度的步骤'), 'timeline 的场景限定为进度数据');
  assert.ok(prompt.includes('不需要逐行文字结论'), 'chart 与 bars 的分工写进了场景列');

  assert.ok(prompt.includes('bars 的数值同样要有依据'), 'bars 的数据纪律在场');
  assert.ok(prompt.includes('定性判断改用 steps / cards 或普通列表表达'));
  assert.ok(prompt.includes('flow 不超过 8 层') && prompt.includes('bars 最多 12 行'), '使用纪律在场');

  // 既有的「不得教」约束与恒定性不受影响
  assert.equal(prompt, buildRichOutputSystemPrompt(), '提示词生成必须恒定');
  assert.ok(!prompt.includes('series') && !prompt.includes('```echarts') && !prompt.includes('stat-card'));
}

{
  // 能力裁剪：每条规则只在两侧组件都启用时出现，不引用模型学不到的名字
  const flowOnly = buildRichOutputSystemPrompt(['flow']);
  assert.ok(flowOnly.includes('| `flow` 围栏 |') && flowOnly.includes('<flow>'));
  assert.equal(selectionOf(flowOnly), '', '只有 flow 时没有可注入的选型规则');
  assert.ok(!flowOnly.includes('mermaid') && !flowOnly.includes('steps') && !flowOnly.includes('cards'));

  assert.deepEqual(ruleNames(buildRichOutputSystemPrompt(['flow', 'diagram'])), ['flow 与 mermaid']);
  assert.deepEqual(ruleNames(buildRichOutputSystemPrompt(['bars', 'chart', 'stat'])), ['bars 与 chart', 'bars 与 stat']);
  assert.equal(selectionOf(buildRichOutputSystemPrompt(['bars'])), '', 'bars 单独启用时没有选型规则');
  assert.deepEqual(ruleNames(buildRichOutputSystemPrompt(['steps', 'flow'])), ['steps 与 flow'], '只启用 steps 时规则只提 steps');
  assert.ok(buildRichOutputSystemPrompt(['cards', 'flow']).includes('- cards 与 flow：'));
  assert.deepEqual(ruleNames(buildRichOutputSystemPrompt(['steps', 'timeline', 'cards', 'table'])), ['steps 与 timeline', 'cards 与 table']);
  // 条目组未启用时，bars 的替代写法不引用它
  assert.ok(buildRichOutputSystemPrompt(['bars']).includes('定性判断改用 普通列表表达'));

  // 两个新组件都未启用：相关文案整段不出现
  const none = buildRichOutputSystemPrompt(['chart', 'stat']);
  assert.ok(!none.includes('bars') && !none.includes('flow') && !none.includes('<selection>'));
}

// ==================== E. 静态样式断言 ====================

{
  const css = readFileSync(path.resolve('entrypoints/sidepanel/components/chat/chat-message-list.css'), 'utf8');

  // bars：条色由 data-tone 驱动的变量决定；解析不出的行不画填充
  assert.match(css, /\.component-bars-block \.bar-fill\s*\{[^}]*background:\s*var\(--bar-color\)/, '条色取 --bar-color');
  assert.match(css, /\.component-bars-block \.bar-row\[data-tone="good"\]\s*\{[^}]*--bar-color:\s*#5aa37a/, 'good 色调着色规则在场');
  assert.match(css, /\.component-bars-block \.bar-row\[data-tone="warn"\]\s*\{[^}]*--bar-color:\s*#d2a03f/, 'warn 色调着色规则在场');
  assert.match(css, /\.component-bars-block \.bar-row-empty \.bar-fill\s*\{[^}]*display:\s*none/, '空行不画填充');

  // flow：层 / 箭头行 / 分叉线共用同一套列模板（箭头才可能落在每个节点的中线上）
  assert.match(
    css,
    /\.component-flow-block \.flow-row,\s*\.component-flow-block \.flow-link-row,\s*\.component-flow-block \.flow-tree\s*\{[^}]*display:\s*grid/,
    '三种行共用 grid 列模板',
  );
  assert.match(css, /\.component-flow-block \[data-cols="3"\]\s*\{[^}]*repeat\(3,\s*minmax\(0,\s*1fr\)\)/, '列数走 data-cols 静态规则');
  assert.match(
    css,
    /\.component-flow-block \.flow-tree-bar\s*\{[^}]*left:\s*calc\(\(100% - 20px\) \/ 6\)/,
    '分叉线横梁按去掉列间距后的列宽定位',
  );
  assert.match(css, /\.component-flow-block \.flow-node\[data-tone="good"\]\s*\{[^}]*background:\s*#eef7f1/, '显式色调染节点底色');
  assert.match(css, /\.component-flow-block \.flow-node-plain\s*\{[^}]*background:\s*transparent/, 'plain 节点无边框无底色');
  assert.match(
    css,
    /\.component-flow-block \.flow-line\[data-cells="2"\]\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
    '两格内容行对齐成两列',
  );
  assert.match(
    css,
    /\.component-flow-block \.flow-tiles\s*\{[^}]*flex-wrap:\s*wrap[^}]*justify-content:\s*center/,
    '小方块弹性排布：放得下排满一行，换行后居中',
  );
  assert.match(css, /\.component-flow-block \.flow-tile\s*\{[^}]*flex:\s*1 1 46px/, '小方块以 46px 为基准伸缩');
  // 窄容器：三列以上的节点收紧内边距与字号（按组件自身宽度判断，而不是窗口宽度）
  assert.match(css, /\.component-flow-block\s*\{[^}]*container-type:\s*inline-size/, '流程图是容器查询的容器');
  const narrow = css.slice(css.indexOf('@container (max-width: 340px)'));
  assert.ok(narrow.includes('.flow-row[data-cols="3"] .flow-node-title') && narrow.includes('font-size: 13px'), '窄容器下三列以上节点的标题降一号');
  assert.ok(narrow.includes('.flow-row[data-cols="3"] .flow-node,') && narrow.includes('padding: 10px 6px'), '窄容器下三列以上节点收紧内边距');
}

console.log('[chat-ui] Flow / bars: registry, envelope, builders, markdown integration, prompt selection, css passed.');
