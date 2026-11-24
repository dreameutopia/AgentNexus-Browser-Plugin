/**
 * 预览入口：统一信封富组件全家福（真实渲染器 → 浏览器预览页）
 *
 * 走生产代码路径（markdownRenderer.renderMessage → 信封解析 → 派生 → 构建），
 * 预览页只提供容器与真实样式表。图表用项目自带 echarts 直接渲染派生
 * option（模拟沙箱页行为——沙箱本体只是 setOption 的隔离宿主），
 * 证明「列式数据 → 宿主派生」链路的最终视觉效果。
 */
import * as echarts from 'echarts';
import { markdownRenderer } from '../entrypoints/sidepanel/utils/chat/markdown-renderer';
import { installComponentImageSaveHandler } from '../entrypoints/sidepanel/utils/chat/component-image-save';
import { installDiagramRenderer, processDiagrams } from '../entrypoints/sidepanel/utils/chat/diagram-renderer';
import { installChartRenderer, processCharts } from '../entrypoints/sidepanel/utils/chat/chart-renderer';
import { parseRichEnvelope, deriveChartOption } from '../entrypoints/sidepanel/utils/chat/rich-components';
import {
  CHART_VIEW_HEIGHT,
  chartNaturalWidth,
  computeChartLayout,
  parseChartOption,
} from '../entrypoints/sidepanel/utils/chat/chart-layout';
import { sanitizeEchartsOptionJson } from '../entrypoints/sidepanel/utils/chat/echarts-option-sanitizer';
import { setLocale } from '../utils/i18n/core';

setLocale('zh-CN');

// 富组件头部的「保存」按钮走 document 级委托（与生产侧边栏同一处安装）；
// 图表 / 图块的异步渲染器也一并接上，预览页才能真正渲染出产物供保存
installComponentImageSaveHandler();
installDiagramRenderer();
installChartRenderer();

interface PreviewCase {
  label: string;
  /** 完整消息 Markdown（围栏 + 前后正文，模拟真实模型输出） */
  markdown: string;
  /** 是否用 echarts 渲染信封 chart 的派生 option（模拟沙箱） */
  liveChart?: boolean;
}

const CASES: PreviewCase[] = [
  {
    label: '信封 chart：时间序列 → 自动折线',
    markdown:
      '近 7 日学习时长呈上升趋势，周末明显放量：\n\n```component\n{"type":"chart","title":"近7日学习时长（分钟）","columns":["日期","学习","复习"],"rows":[["周一",35,12],["周二",50,8],["周三",20,25],["周四",64,18],["周五",45,30],["周六",90,42],["周日",75,20]]}\n```\n',
    liveChart: true,
  },
  {
    label: '信封 chart：占比语义 → 自动饼图',
    markdown:
      '```component\n{"type":"chart","title":"本次爬取链接状态分布","columns":["状态","占比"],"rows":[["200 正常",70],["301 跳转",15],["404 失效",10],["超时",5]]}\n```\n',
    liveChart: true,
  },
  {
    label: '信封 chart：显式 radar（宿主转置派生）',
    markdown:
      '```component\n{"type":"chart","kind":"radar","title":"两套技能方案能力对比","columns":["维度","方案A","方案B"],"rows":[["稳定性",8,6],["速度",6,9],["上下文效率",9,5],["弱模型友好",8,7],["扩展性",7,8]]}\n```\n',
    liveChart: true,
  },
  {
    label: '信封 stat：说明在前、变化在最后（无确切变化数据可整列省略）',
    markdown:
      '本周学习小结如下：\n\n```component\n{"type":"stat","title":"本周学习总结","columns":["指标","当前值","说明","环比"],"rows":[["连续打卡","6 天","最长纪录 12 天","+1 天"],["新增词汇","214 个","复习掌握 58 个","+12.3%"],["学习时长","5.4 小时","日均 46 分钟","-8.2%"],["正确率","87.5%","近 7 日均值"]]}\n```\n',
  },
  {
    label: '信封 stat：7 行超限 → 改判表格渲染（不落源码降级）',
    markdown:
      '2026-11-16 单日核心指标如下：\n\n```component\n{"type":"stat","title":"2026-11-16 单日核心指标","source":"生意参谋-商品排行（当前页面全量108条）","columns":["指标","当前值","说明"],"rows":[["支付金额","574.80元","全店合计"],["支付件数","4件","仅4个商品成交"],["访客数","182人","108个商品合计"],["支付转化率","2.2%","4/182"],["客单价","143.70元/件","574.80/4"],["在售商品数","108个","全部有流量"],["成功退款","0.00元","当日无退款"]]}\n```\n',
  },
  {
    label: '信封 table：数值右对齐 + 状态着色',
    markdown:
      '```component\n{"type":"table","title":"本次性能审计 TOP 页面","columns":["页面","LCP(ms)","CLS","请求数","状态"],"rows":[["首页",1240,0.02,43,"良好"],["商品详情",2300,0.11,67,"需优化"],["购物车",980,0.01,28,"良好"],["结算页",4100,0.35,92,"超标"]]}\n```\n',
  },
  {
    label: '信封 timeline：状态列自动着色',
    markdown:
      '任务执行过程：\n\n```component\n{"type":"timeline","title":"本次任务执行过程","columns":["步骤","动作","状态","耗时"],"rows":[["1","打开目标页面并等待加载","完成","2.1s"],["2","提取商品列表 48 项","完成","0.8s"],["3","逐项进入详情页采集价格","进行中","31s"],["4","汇总去重并导出 XLSX","待办","—"]]}\n```\n',
  },
  {
    label: '信封 tree：路径 → 缩进结构树',
    markdown:
      '```component\n{"type":"tree","title":"导出的书签结构","columns":["路径","备注"],"rows":[["工作/",""],["工作/文档/","周报与纪要"],["工作/文档/2026-Q3.md",""],["工具/",""],["工具/AI 服务/",""],["工具/AI 服务/Claude.md",""],["工具/AI 服务/OpenAI.md",""],["娱乐/",""]]}\n```\n',
  },
  {
    label: '信封 insight：关键见解卡（结论 + 证据 + 来源 + 置信度）',
    markdown:
      '本次调研的三条关键结论：\n\n```component\n{"type":"insight","title":"关键结论","source":"IDC 2026 全球 AI 支出报告 · 三个独立来源交叉","columns":["洞察","证据","来源","置信度"],"rows":[["企业侧投入仍在加速","2026 年支出同比 +18%，连续三年双位数增长","idc.example.com/report","高"],["增长主要由推理侧带动","推理服务占新增支出的 61%（上年 44%）","gartner.example.com/ai","中"],["自建算力的性价比优势收窄","自有集群单位成本较云 API 仅低 9%，低于去年的 24%","analyst-note.example.org","中"]]}\n```\n',
  },
  {
    label: '信封 insight：来源脚注 + 未识别置信度归未验证档',
    markdown:
      '```component\n{"type":"insight","source":"内部看板（未公开）","columns":["结论","证据","来源","置信度"],"rows":[["库存周转天数上升","周转 47 天（上月 44 天）","内部库存看板","待复核"]]}\n```\n',
  },
  {
    label: '信封 table：组件级来源脚注',
    markdown:
      '```component\n{"type":"table","title":"本次采集的字段来源","source":"各页面公开接口 · 采集于 2026-11-10","columns":["字段","来源接口","状态"],"rows":[["价格","/api/v2/price","正常"],["库存","/api/v2/stock","降级"],["销量","/api/v2/sales","正常"]]}\n```\n',
  },
  {
    label: 'diff 原生围栏：行级着色 + 统计徽标',
    markdown:
      '顺手调整了净化器上限：\n\n```diff\n--- a/echarts-option-sanitizer.ts\n+++ b/echarts-option-sanitizer.ts\n@@ -34,7 +34,7 @@\n-const MAX_SERIES = 4;\n+const MAX_SERIES = 8;\n const MAX_DATA_POINTS_PER_SERIES = 500;\n+const MAX_DATASET_ROWS = 1_000;\n```\n',
  },
  {
    label: 'mermaid 原生围栏：本地渲染 SVG（异步渲染器）',
    markdown:
      '导出链路：\n\n```mermaid\nflowchart LR\n  A[信封数据] --> B[宿主派生]\n  B --> C[ECharts 沙箱]\n  C --> D[保存为 PNG]\n```\n',
  },
  {
    label: 'legacy ```echarts 直连：历史消息继续渲染（骨架态）',
    markdown:
      '```echarts\n{"title":{"text":"旧版直连图表"},"xAxis":{"type":"category","data":["a","b","c"]},"series":[{"type":"bar","data":[3,5,8]}]}\n```\n',
  },
  {
    label: '失败降级：非法信封 → 源码代码块（信息不丢）',
    markdown: '```component\n{"type":"chart", 这里不是合法 JSON\n```',
  },

  // ── 条目组（```steps / ```cards）：图标 + 标题 + 说明 ──────────────────────

  {
    label: 'cards：并列方案（参考图 1）—— 状态图标自带颜色，其余中性',
    markdown:
      '### 五、我会如何为你的项目确定最终方案？\n\n```cards\n[check-circle] Windows 主方案：Junction + Java NIO\n不要求管理员权限，不要求开启开发者模式，不安装额外驱动。\n\n[check-circle] Linux/macOS：Symbolic Link + Java NIO\n与 Windows 共用目录引用、去重、监听和自动修复逻辑。\n\n[shield] 不支持链接的环境：显式回退\nJava 内部仍可使用逻辑引用，但不能假装操作系统目录已经成功映射。若要求所有普通软件都能透明访问且绝不复制数据，这类文件系统上就无法保证实现。\n```\n',
  },
  {
    label: 'steps numbered：逐条展开的要点（参考图 3）',
    markdown:
      '### 二、这种人格最大的优势\n\n```steps numbered\n[compass] 战略思维与长期布局\n容易从局部问题中抽象出整体规律，思考的不只是当前怎么办，而是未来的发展方向、潜在风险和系统性机会。\n\n[network] 系统性思考能力\n喜欢把复杂事物拆分为结构、模块、规则和相互依赖关系，适合处理技术架构、商业模式、流程设计等问题。\n\n[target] 独立判断与执行倾向\n不容易仅因为多数人认同某个观点就接受它，更愿意验证其合理性。A 倾向还可能让人更愿意把想法转化为行动。\n\n[users] 理性与共情之间的平衡\nH 是比较有意思的部分。它意味着一个偏重逻辑的人，也可能重视合作关系、他人的感受与相互信任。\n```\n',
  },
  {
    label: 'steps：带缩进代码的操作步骤（参考图 2，单围栏内完整承载）',
    markdown:
      '### 四、一次真实的安装与执行应该怎样工作？\n\n假设用户 A 和用户 B 都希望使用 Claude Code。\n\n```steps\n[box] 第一步：用户 A 安装 Claude Code 连接器\n后端创建一条用户级安装记录：\n\n    ```text\n    installation_id = inst_A_001\n    connector_id    = claude-code\n    owner_user_id   = user_A\n    status          = NEED_AUTH\n    ```\n\n这个**时候不启动 Docker**，也不重新安装 Claude Code。\n\n[key] 第二步：用户 A 配置自己的 API Key\nAPI Key 被加密保存到凭证服务，数据库只记录凭证引用：\n\n    ```text\n    installation_id = inst_A_001\n    credential_ref  = vault://claude/user_A\n    status          = READY\n    ```\n\n用户 B 有自己的 `inst_B_001` 和凭证引用。两人的密钥不会混在一起。\n\n[chat] 第三步：用户 A 在会话 1 使用 Claude Code\n调度器先验证安装记录、会话归属、配额和授权范围，然后创建执行任务。\n```\n',
  },
  {
    label: 'steps + 条目间夹正文代码块：不编号，序号写在标题里',
    markdown:
      '```steps\n[box] 第一步：安装连接器\n后端创建一条用户级安装记录：\n```\n\n```text\ninstallation_id = inst_A_001\nstatus          = NEED_AUTH\n```\n\n这一步**不启动 Docker**。\n\n```steps\n[key] 第二步：配置 API Key\n数据库只记录凭证引用：\n```\n',
  },
  {
    label: 'steps：要点行 + 行内代码 + 链接（说明走行内 Markdown）',
    markdown:
      '```steps\n[search] 先确认现状\n打开 [开发者文档](https://example.com/docs) 核对版本要求：\n\n- Node.js ≥ 20\n- 已启用 `corepack`\n- 磁盘剩余空间 ≥ 2 GB\n\n[tool] 再执行迁移\n运行 `npm run migrate`，完成后重新加载扩展。\n```\n',
  },
  {
    label: 'cards tone=warn icon=warning：整组色调 → 提示卡（容器随之着色）',
    markdown:
      '```cards tone=warn icon=warning\n升级前请注意\n备份数据库，并记录当前版本号。\n\n回滚窗口只有 15 分钟\n超时后旧版本的索引会被清理，无法直接降级。\n\n[check:neutral] 已确认兼容\n插件 SDK 版本不受影响。\n```\n',
  },
  {
    label: 'steps tone=info：正文左缘提示条',
    markdown:
      '```steps tone=info\n[info] 什么是工作区\n每次会话默认有一个独立的工作区目录。\n\n[folder] 文件去哪了\n导出的文件落在 `content/` 下，可在侧边栏直接下载。\n```\n',
  },
  {
    label: 'steps numbered icon=none：纯编号清单（无图标）',
    markdown:
      '```steps numbered icon=none\n清理缓存\n关闭扩展后删除 `Cache` 目录。\n\n重新授权\n在设置页重新登录账号。\n\n重建索引\n首次打开会慢几秒，属正常现象。\n```\n',
  },
  {
    label: 'steps icon=check numbered：声明整组默认图标后省略方括号（混写一条 [none] 也切得对）',
    markdown:
      '```steps numbered icon=check\n需求梳理\n与业务方确认范围。\n\n技术方案\n给出两个候选并说明取舍。\n\n[none] 风险登记\n只列不解决，交给评审会。\n\n灰度发布\n先放 5% 流量观察 24 小时。\n```\n',
  },
  {
    label: '容错：漏写方括号（按空行分段）/ 认不出的图标名（中性圆点）/ 首行写参数',
    markdown:
      "```cards\n直方图均衡\n拉伸整体对比度，适合背光照片。\n\nCLAHE\n局部自适应，不会放大噪声。\n```\n\n```steps\nnumbered\n[rocketship] 认不出的图标名\n回落成中性圆点，条目照常显示。\n\n[🧭] emoji 图标\n同样可解析。\n\n[Check_Circle] 大小写与下划线\n归一后命中 check-circle。\n```",
  },
  {
    label: '容错：方括号说明行不被误判 / 条目内多段与要点混排',
    markdown:
      '```steps\n[check] 标题\n[1] 这一行是脚注不是新条目\n[注意] 这一行也是说明\n\n- 要点一\n- 要点二\n\n第二段说明。\n\n[x-circle] 失败项\n图标默认红色（状态图标自带色调）。\n```\n',
  },
  {
    label: 'English: steps with explicit tones and markdown links',
    markdown:
      '```steps numbered\n[check] Install the connector\nRun the installer, then **restart the browser**.\n\n- No admin rights required\n- No developer mode\n\n[shield:info] Store the credential\nThe key is encrypted at rest; see [the guide](https://example.com/guide).\n\n[x:neutral] Unsupported platforms\nFall back to explicit copying.\n```\n',
  },
  {
    label: '超限留痕：61 条只显示前 50 条',
    markdown:
      '```steps\n' +
      Array.from({ length: 61 }, (_, i) => `[check] 第 ${i + 1} 条\n这是第 ${i + 1} 条的说明。`).join('\n\n') +
      '\n```\n',
  },
  {
    label: '降级：空围栏 → 普通代码块',
    markdown: '```steps\n   \n```\n',
  },

  // ── 指标条（信封 bars）与卡片式流程图（```flow）────────────────────────────

  {
    label: 'bars：能力画像（参考图 10）—— 右侧结论 + 单行换色',
    markdown:
      '### 六、我的综合评价\n\n```component\n{"type":"bars","title":"INTJ-H-A 的优势与风险画像","source":"依据类型描述制作的定性示意，并非心理测量评分，也不是经过统计验证的人格能力数据","columns":["维度","倾向强度","评价","色调"],"rows":[["长期规划倾向",95,"典型倾向","info"],["独立思考倾向",93,"典型倾向","info"],["系统分析倾向",90,"典型倾向","info"],["决策推进倾向",78,"较明显","info"],["人际协调倾向",65,"较明显","info"],["灵活接受变化",45,"需要关注","neutral"]]}\n```\n',
  },
  {
    label: 'bars："max":5 的 5 分制（右侧显示 数值 / 满格）',
    markdown:
      '```component\n{"type":"bars","max":5,"columns":["工具","评分"],"rows":[["导出速度",4.6],["模板质量",4.2],["上手难度",3.1],["协作能力",2.4]]}\n```\n',
  },
  {
    label: 'flow：分层架构 + 一对三分叉线 + 强调出口（参考图 7）',
    markdown:
      '### 三、实际应该如何架构？\n\n```flow\nSpring Boot · 文件资源管理服务\n维护目录映射、来源身份、访问权限、变更规则\n\nJava UnionFS Engine\n三个系统共用同一套合并引擎\n- 路径解析与映射 | 同源目录去重\n- 重名冲突处理 | 读写直接转发\n- 缓存失效管理 | 循环依赖检测\n\n[none:info] jFUSE · Java 文件系统接口\n\nLinux\nlibfuse3\n||\nmacOS\nmacFUSE\n||\nWindows\nWinFsp\n\n[folder:good] 操作系统中的真实可访问挂载路径\n所有常规应用通过文件系统 API 访问\n```\n',
  },
  {
    label: 'flow：一分二再汇聚（参考图 4）',
    markdown:
      '```flow\n[none:info] Java 资源映射管理器\n统一记录 b/C、d/C 等引用关系\n\n[folder] 宿主机目录\nJava NIO 创建软链接\nb/C → a/C\nd/C → a/C\n||\n[box:info] Docker 容器\n直接挂载真实来源\n/workspace/C\n← /data/a/C\n\n[database:good] 唯一的真实文件数据：a/C\n没有数据副本，宿主机和容器都访问同一来源\n```\n',
  },
  {
    label: 'flow：纵向三层 + 两格内容行（参考图 5）',
    markdown:
      '```flow\n目录映射配置\n记录 b 引用哪些资源、c 引用哪些资源、d 合并哪些目录\n\nJava Mapping Reconciler\n- 来源解析 | 同源去重\n- 冲突检测 | 计算目标链接\n- 差异更新 | 断链修复\n\nJava NIO 文件操作\n只创建、删除、维护符号链接，不复制真实文件数据\n\n[folder:good] 实际目录 b、c、d\n普通操作系统目录，无需自定义文件系统\n```\n',
  },
  {
    label: 'flow：并排的双来源 + 带文字的箭头 + 小方块 + 图注（参考图 6）',
    markdown:
      '```flow\n[folder:info] 源目录 a\nA、B、C\n||\n[folder:good] 源目录 b\nV、X、Y\n\n--> Java 扫描、合并、创建链接\n\n目标目录 c\n[link] A\n[link] B\n[link] C\n[link] V\n[link] X\n[link] Y\n\n> c 是真实存在的目录，但内部的 A、B、C、V、X、Y 都可以是软链接，文件内容仍在 a、b 中。\n```\n',
  },
  {
    label: 'flow：纯文字节点（[plain]）夹在卡片节点之间（参考图 8）',
    markdown:
      '```flow\n项目资源管理器\n来源注册 · 权限验证 · 文件身份 · 变更审计\n\n[plain] 目录 a\nA · B · C\n||\n[plain] 目录 b\nV · X · Y\n\n虚拟目录合并引擎\n展开来源依赖 → 识别重复来源 → 解决命名冲突 → 生成统一目录视图\n\n[none:good] AI 只读访问\n联合目录视图\n||\n[none:info] 专用写入工具\n授权 · 冲突 · 审计\n```\n',
  },
  {
    label: 'flow：管线（参考图 9）—— 中段并排两条路线',
    markdown:
      '```flow\n用户资料 / Markdown / PDF / Word / 主题描述\n\nAgent 内容分析、演示大纲与风格规划\n确定受众、故事线、页数、内容密度、主题\n\n网页高视觉路线\nFrontend Slides / Huashu Design\nHTML + CSS + 动画\n||\n原生可编辑路线\nPPT Master / Anthropic PPTX\nPptxGenJS + 原生元素\n\n统一渲染预览与质量检查\n文字溢出、元素重叠、缺失字体、视觉一致性\n\n最终导出：PPTX / HTML / PDF\n```\n',
  },
  {
    label: 'flow 容错：标题行里的 A --> B --> C / 「标题 | 说明」简写 / 空围栏降级',
    markdown:
      '```flow\n采集 --> 清洗 --> 入库\n```\n\n```flow\nWindows | WinFsp\n||\nmacOS | macFUSE\n```\n\n```flow\n   \n```\n',
  },
  {
    label: '保存浮标：默认低调常驻（50%），鼠标悬停容器时完全显形',
    markdown:
      '上面的每个富组件右上角都骑着一个「保存」悬浮标——它不占一行，也不遮挡内容。\n\n```cards\n[shield] 悬停我看看\n浮标会从半透明变成完全显形。\n\n[check-circle] 表格 / 图表 / 流程图都是同一枚浮标\n导出的是组件本身的高清 PNG。\n```\n',
  },
];

function mount(): void {
  const root = document.getElementById('cases');
  if (!root) return;

  for (const testCase of CASES) {
    const stage = document.createElement('section');
    stage.className = 'stage';
    const caption = document.createElement('h3');
    caption.textContent = testCase.label;
    stage.appendChild(caption);

    const body = document.createElement('div');
    body.className = 'message-body';
    body.innerHTML = markdownRenderer.renderMessage(testCase.markdown);
    stage.appendChild(body);
    root.appendChild(stage);

    // 模拟沙箱页：把信封 chart 的派生 option 用 echarts 直接渲染进骨架。
    // 预览页没有 chrome.runtime.getURL，真实的沙箱 iframe 走不通，这里
    // 复刻**同样的三层结构与缩放**（chart-stage > chart-fit > 画布），
    // 保证预览所见与生产一致。
    if (testCase.liveChart) {
      const block = body.querySelector<HTMLElement>('.chart-block[data-chart-input="envelope"]');
      const source = block?.querySelector('.chart-source code')?.textContent ?? '';
      const parsed = parseRichEnvelope(source);
      if (parsed.ok) {
        const derived = deriveChartOption(parsed.envelope);
        if (derived.ok) {
          const sanitized = sanitizeEchartsOptionJson(JSON.stringify(derived.option));
          if (sanitized.ok) {
            const chartBody = block?.querySelector<HTMLElement>('.chart-body');
            if (chartBody && block) {
              const natural = chartNaturalWidth(
                parseChartOption(sanitized.json),
              );
              const available = chartBody.clientWidth || 640;
              const layout = computeChartLayout(available, natural);

              const stage = document.createElement('div');
              stage.className = 'chart-stage';
              const fit = document.createElement('div');
              fit.className = 'chart-fit';
              const canvas = document.createElement('div');
              canvas.style.width = `${layout.renderWidth}px`;
              canvas.style.height = `${CHART_VIEW_HEIGHT}px`;
              canvas.style.transformOrigin = 'left top';
              if (layout.scale < 1) canvas.style.transform = `scale(${layout.scale})`;

              fit.appendChild(canvas);
              stage.appendChild(fit);
              chartBody.innerHTML = '';
              chartBody.appendChild(stage);
              stage.style.width = `${available}px`;
              stage.style.height = `${layout.paintedHeight}px`;
              stage.style.overflowX = layout.scrollable ? 'auto' : 'hidden';
              fit.style.width = `${layout.paintedWidth}px`;
              fit.style.height = `${layout.paintedHeight}px`;

              const instance = echarts.init(canvas);
              instance.setOption(JSON.parse(sanitized.json));
              block.dataset.chartState = 'done';
            }
          }
        }
      }
    }
  }

  // 图表 / 图块（Mermaid / PlantUML）走生产异步渲染器；
  // 预览页没有 [data-streaming] 标记，扫描会立即渲染
  processDiagrams(root);
  processCharts(root);
}

mount();
