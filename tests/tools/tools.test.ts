/**
 * 工具领域单元测试
 *
 * 覆盖：
 *   1. 注册契约：全量注册无重名、分类桶与 Map 一致、metadata/名称/Schema 三对齐
 *   2. 场景预设对齐：tool-presets 每个场景的工具 ID 必须真实注册（防下线残留）
 *   3. 测试面板目录对齐：tool-definitions 静态目录里的工具必须真实注册
 *   4. 文档防漂移：TOOL_REGISTRATION_STATUS.md 分类表的名称、数量、总数与注册表一致
 *   5. 命名常量对齐：TOOL_NAMES 每个规范名必须指向已注册工具或内联处理消息
 *   6. 数据暂存区：JSON 校验先于容量淘汰（非法数据不得误删旧批次）、形态分析、
 *      合并/删除、按字段去重（dedupe）与信封路径提取（extract）、
 *      不可序列化值报错、超限拒绝
 *   7. 实际节点引用与显式快照：分页唯一性、过滤条件、跨页面/frame 生命周期与二次核验
 *   8. 注入荷载真实行为：源码在干净作用域求值（验证序列化自包含）+ jsdom DOM——
 *      buttons/inputs 两模式采集与评分、regex 命中置顶、容器级 xpath 祖先链、
 *      遮挡剔除、非法过滤条件的模式化报错、enhance 点击/填充与遮挡/未命中报错
 *   9. browser_page_exec 数据通道：默认暂存（省略 saveResult 即存、trigger 三态
 *      default/explicit/auto）、超 2000 字符强制暂存（阈值边界 2000/2001）、
 *      前 2000 字符预览封装、readRef 分页读取
 *      （首页/续读/尾页/越界收敛/limit 收敛/无标签页）、参数与模式互斥防御、
 *      捕获/暂存失败的有界降级与告警
 *  10. plan_tool 契约（五动作/failed 必填校验/未知 id 回显/重建提示）+ 计划
 *      状态提醒判定（plan-reminder 纯函数）+ plan-store 幂等水合
 *      （见 ./plan.test.ts）
 *  11. browser_dom_explore：parent/children/siblings/similar 荷载行为、
 *      重复模式两种形态与生成选择器、noPattern、visibleOnly/depth、
 *      宿主分页快照（40/页/STALE 语义/参数防御）（见 ./dom-explore.test.ts）
 *  12. 页面正文通道：结构化荷载序列化自包含 + jsdom DOM 行为
 *      （标题/表格 rowspan·colspan/列表/代码块/链接/shadow·slot/噪声剔除）、
 *      宿主流程（CSV content,page,totalPages,ref 交付、多 frame 组装、
 *      3000 字符自动分页 + ref 续读含代理项跨页配对、url 前台打开模式
 *      （激活标签页、加载就绪后提取、标签页保留不关闭）、tabId 解析、
 *      参数互斥与越界防御）+ read_website（同源提取、content/*.md 落盘、
 *      content/*.md 落盘、file_util 续读、短内容不落盘）
 *  13. 数据通道治理 + xlsx 数据源统一：dedupe/extract 领域契约与工具动作契约、
 *      xlsx 混排（dataRef 表 + 手写公式表）、数据来源二选一/字段误用/空表/
 *      失效引用的精准报错、openaiSchema 数据源声明（见 ./xlsx-dataref.test.ts）
 *  14. 工作区文件工具体系：file_util 契约（读取分页 3000 字符/页、创建防
 *      覆盖、追加/编辑/删除、类型限制、Office 转 Markdown 返回路径+字数）、
 *      文件类型判定（后缀 + 无后缀固定名）、文本解码阶梯（UTF-8/GBK/BOM）、
 *      Office→Markdown 转换（xlsx/docx/pptx）、上传文件清单表格与固定提示词
 *      （见 ./file-util.test.ts）
 *
 * 运行：node tests/tools/run.mjs   （或 npm run test:tools）
 */

import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// ==================== 极简断言 ====================

let passed = 0;
const failures: string[] = [];

function check(cond: boolean, label: string, extra?: unknown): void {
  if (cond) passed++;
  else failures.push(label + (extra !== undefined ? ` => ${JSON.stringify(extra)}` : ''));
}

function eq(actual: unknown, expected: unknown, label: string, extra?: unknown): void {
  check(
    JSON.stringify(actual) === JSON.stringify(expected),
    label,
    extra !== undefined ? extra : { actual, expected },
  );
}

// ==================== 扩展 API 全局桩 ====================
// 必须先于任何应用模块求值安装。ESM 静态 import 会被提升到顶部，
// 因此所有应用模块一律通过下方的动态 import 在桩安装完成后加载。

const memoryLocal = new Map<string, unknown>();
const memorySession = new Map<string, unknown>();

function createStorageArea(memory: Map<string, unknown>) {
  // 同时支持 Promise 风格（data-ref-store 等 await 调用）与回调风格
  // （file-manager 等 chrome.storage 原生回调调用）——回调不触发会永久挂起。
  return {
    async get(
      keys: unknown,
      callback?: (items: Record<string, unknown>) => void,
    ): Promise<Record<string, unknown>> {
      const out: Record<string, unknown> = {};
      if (keys === null || keys === undefined) {
        for (const [k, v] of memory) out[k] = structuredClone(v);
        callback?.(out);
        return out;
      }
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) {
        if (typeof key === 'string' && memory.has(key)) {
          out[key] = structuredClone(memory.get(key));
        }
      }
      callback?.(out);
      return out;
    },
    async set(
      items: Record<string, unknown>,
      callback?: () => void,
    ): Promise<void> {
      for (const [k, v] of Object.entries(items)) memory.set(k, structuredClone(v));
      callback?.();
    },
    async remove(keys: unknown, callback?: () => void): Promise<void> {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) {
        if (typeof key === 'string') memory.delete(key);
      }
      callback?.();
    },
    async clear(callback?: () => void): Promise<void> {
      memory.clear();
      callback?.();
    },
  };
}

/** 可按测试用例覆盖的标签页状态 */
interface TabStubState {
  tabs: Array<{ id?: number; url?: string; status?: string; windowId?: number }>;
  /** chrome.scripting.executeScript 的注入结果（按调用类型自动分流） */
  payloadResults: unknown[];
  /** 注入调用抛出的异常（模拟注入失败） */
  payloadThrow: unknown;
}

const tabStub: TabStubState = {
  tabs: [{ id: 1, url: 'https://example.com/', status: 'complete', windowId: 1 }],
  payloadResults: [],
  payloadThrow: null,
};

function resetTabStub(): void {
  tabStub.tabs = [{ id: 1, url: 'https://example.com/', status: 'complete', windowId: 1 }];
  tabStub.payloadResults = [];
  tabStub.payloadThrow = null;
}

function installGlobalStubs(): void {
  const stub: Record<string, unknown> = {};
  stub.runtime = {
    id: 'agentnexus-test',
    getManifest: () => ({ manifest_version: 3, name: 'test' }),
    onMessage: { addListener: () => undefined },
    onInstalled: { addListener: () => undefined },
    onConnect: { addListener: () => undefined },
    sendMessage: async () => undefined,
  };
  stub.storage = {
    local: createStorageArea(memoryLocal),
    session: createStorageArea(memorySession),
    managed: createStorageArea(new Map()),
    onChanged: { addListener: () => undefined },
  };
  stub.tabs = {
    query: async () => tabStub.tabs.map(t => ({ ...t })),
    get: async (tabId: number) => {
      const found = tabStub.tabs.find(t => t.id === tabId);
      if (!found) throw new Error(`No tab with id: ${tabId}.`);
      return { ...found };
    },
    reload: async () => undefined,
    sendMessage: async () => undefined,
    create: async () => ({ id: 99, url: 'about:blank' }),
    update: async () => ({ id: 1, url: 'https://example.com/' }),
    remove: async () => undefined,
    setZoom: async () => undefined,
  };
  stub.scripting = {
    executeScript: async () => {
      if (tabStub.payloadThrow) throw tabStub.payloadThrow;
      return tabStub.payloadResults;
    },
  };
  stub.debugger = undefined;
  stub.downloads = {
    query: async () => [],
    download: async () => 1,
    onChanged: { addListener: () => undefined },
  };
  stub.permissions = { contains: async () => true, request: async () => true };
  stub.windows = { getAll: async () => ({ id: 1, state: 'normal' }), getLastFocused: async () => ({ id: 1, type: 'normal' }) };

  (globalThis as Record<string, unknown>).chrome = stub;
  // WXT 自动导入的 browser 别名：部分模块按扩展环境引用，桩等同 chrome
  (globalThis as Record<string, unknown>).browser = stub;
}

installGlobalStubs();

// ==================== 动态加载被测模块 ====================

const { toolRegistry, registerAllTools } = await import('../../tools/index');
const { TOOL_NAMES } = await import('../../common/constants');
const { SCENARIO_PRESETS, CORE_PAGE_TOOL_IDS, CORE_SESSION_TOOL_IDS } = await import('../../utils/tools/tool-presets');
const { categories: catalogCategories } = await import(
  '../../entrypoints/sidepanel/components/tool/tool-definitions'
);
const { dataRefStore } = await import('../../utils/data-ref-store');

// ==================== 1. 注册契约 ====================

registerAllTools();
if (process.argv[2] === '--export-connector-references' || process.argv[2] === '--check-connector-references') {
  const { exportConnectorReferences } = await import('./connector-tool-references');
  await exportConnectorReferences(toolRegistry, process.argv[2] === '--check-connector-references');
  process.exit(0);
}
// 文档工具（document_tool）**只在 sidepanel 注册**（见 tools/index.ts 的说明：
// 它的重依赖约 2.7MB，而 background 是 service worker 入口、Vite 强制内联
// 动态 import，静态可达就会让 background 白背这份冷启动开销）。
// 本测试在 Node 环境（无 DOM）跑，等价于 background 侧的注册集合——
// 因此这里显式补上 sidepanel 侧的那一份，让下面的断言对齐
// 「两上下文注册表的并集」，也就是工具的真实全集。
await import('../../tools/document').then(({ registerDocumentTools }) => registerDocumentTools());

{
  const tools = toolRegistry.getAll();
  const stats = toolRegistry.getStats();

  check(tools.length > 0, 'registerAllTools 注册了工具', tools.length);

  // 无重名（Map 键唯一）+ 分类桶引用总数与 Map 一致（防同名工具重复入桶）
  const names = tools.map(t => t.name);
  eq(new Set(names).size, names.length, '注册表无重名工具');
  const bucketTotal = Object.values(stats.categories).reduce((sum, n) => sum + n, 0);
  eq(bucketTotal, tools.length, '分类桶工具数总和 = 注册表工具总数');
  eq(stats.totalTools, tools.length, '统计 totalTools 与实际一致');
  eq(new Set(toolRegistry.getToolIds()).size, tools.length, 'getToolIds 唯一');

  // 重复注册幂等性：同一实例再注册不得改变桶计数
  const before = toolRegistry.getStats().totalTools;
  if (tools.length > 0) {
    toolRegistry.register(tools[0]);
    eq(toolRegistry.getStats().totalTools, before, '同一实例重复注册为幂等操作');
    const bucketAfter = toolRegistry.getStats();
    const totalAfter = Object.values(bucketAfter.categories).reduce((s, n) => s + n, 0);
    eq(totalAfter, tools.length, '重复注册后分类桶不产生重复项');
  }

  for (const tool of tools) {
    const label = `工具 ${tool.name}`;
    check(typeof tool.name === 'string' && tool.name.length > 0, `${label}: name 非空`);
    check(!!tool.metadata, `${label}: metadata 存在`);
    eq(tool.metadata?.name, tool.name, `${label}: metadata.name === name`);
    check(!!tool.metadata?.category, `${label}: metadata.category 非空`);
    check(!!tool.metadata?.version, `${label}: metadata.version 非空`);
    check(!!tool.metadata?.description, `${label}: metadata.description 非空`);

    const schema = tool.openaiSchema;
    check(!!schema && schema.type === 'function', `${label}: openaiSchema.type === 'function'`);
    eq(schema?.function?.name, tool.name, `${label}: schema.function.name === name`);
    check(
      typeof schema?.function?.description === 'string' && schema.function.description.length > 0,
      `${label}: schema 描述非空`,
    );
    eq(schema?.function?.parameters?.type, 'object', `${label}: 参数容器为 object`);
  }

  console.log(
    `[注册表] 共 ${tools.length} 个工具，按 metadata.category 分组：\n` +
      Object.keys(stats.categories)
        .sort((a, b) => a.localeCompare(b))
        .map(cat => {
          const names = toolRegistry
            .getByCategory(cat)
            .map(t => t.name)
            .sort((a, b) => a.localeCompare(b));
          return `  ${cat} (${names.length}): ${names.join(' ')}`;
        })
        .join('\n'),
  );
}

// ==================== 2. 场景预设对齐 ====================

{
  const registered = new Set(toolRegistry.getToolIds());
  for (const [scenario, ids] of Object.entries(SCENARIO_PRESETS)) {
    check(Array.isArray(ids) && ids.length > 0, `场景 ${scenario} 非空`);
    const seen = new Set<string>();
    for (const id of ids as string[]) {
      check(registered.has(id), `场景 ${scenario} 的工具 ${id} 已注册`);
      check(!seen.has(id), `场景 ${scenario} 无重复工具 ${id}`);
      seen.add(id);
    }
  }
  for (const id of CORE_PAGE_TOOL_IDS) {
    check(registered.has(id), `核心页面工具 ${id} 已注册`);
  }
  // 核心会话工具契约：四个全局工具（interact / 正文 / 计划 / 笔记）全部真实注册——
  // note_tool 升级核心层后，场景清单不再登记 note，此处是「它恒定可用」的唯一测试锚
  for (const id of CORE_SESSION_TOOL_IDS) {
    check(registered.has(id), `核心会话工具 ${id} 已注册`);
  }
  check(CORE_SESSION_TOOL_IDS.includes('plan_tool') && CORE_SESSION_TOOL_IDS.includes('note_tool'),
    'plan_tool 与 note_tool 同为核心层无条件注入');

  // —— 视觉重拍豁免契约（noVisionRecapture 单一事实源）——
  // 豁免 = true 的准入：纯读不碰像素/视口/活动标签页，且不替换 GUI 截图身份。
  // 漏标只是多一次重拍（安全），错标会让模型拿失效截图坐标继续操作（危险），
  // 因此本清单收紧/扩张都必须同步 needsVisionRefresh 语义评审。
  // 注：只读观察已并入 vision_gui 的 action 面——read/zoom 的豁免走
  // gui-contract 的动作级判定（visionGuiRefresh），不经过本字段；
  // 原 vision_read* 独立工具已删除。
  // 合并型多语义工具（browser_tabs / browser_navigation）混有纯读与改视图
  // 两类 action，工具级无法用一个布尔表达——其纯读 action（tabs 的
  // list/windows、navigation 的 wait）走 needsVisionRefresh 的 action 级豁免
  //（PURE_READ_ACTIONS），工具 metadata 保持缺省保守。
  const NO_RECAPTURE_TOOLS = [
    'read_website', 'browser_get_page_info',
    'browser_observe', 'browser_dom_explore', 'browser_network_capture',
    'plan_tool', 'interact', 'note_tool', 'data_ref_tool', 'skill_tool', 'file_util',
  ];
  for (const id of NO_RECAPTURE_TOOLS) {
    check(toolRegistry.getTool(id)?.metadata.noVisionRecapture === true, `纯读工具 ${id} 声明 noVisionRecapture=true`);
  }
  // 必须保守重拍的高危反例：改页面 / 等待变化 / 内部自拍替换截图身份 /
  // 名单特例工具（screenshot 按名字、vision_gui 按 action 由 needsVisionRefresh
  // 单独处理，不依赖字段）；get_page_html 属自定义组合扩展组，未经确认保持缺省保守。
  // browser_navigation / browser_tabs 为合并型工具：除 action 级豁免名单外
  //（list/windows/wait）一律保守，工具 metadata 绝不可标 true。
  for (const id of ['web_search', 'platform_search', 'browser_interact', 'browser_navigation',
    'browser_tabs', 'browser_page_exec', 'screenshot',
    'vision_gui', 'ocr', 'extract_data', 'ai_locate', 'browser_console', 'browser_get_page_html',
    // browser_input 会派发可信按键并改写剪贴板/页面内容（粘贴真实发生），
    // 截图身份与页面像素都可能随之变化 → 必须保守重拍。
    'browser_input',
    // browser_upload 装载文件会推进页面状态（上传进度/文件名回显）→ 同理保守。
    'browser_upload']) {
    check(toolRegistry.getTool(id)?.metadata.noVisionRecapture !== true, `工具 ${id} 保持保守重拍（未豁免）`);
  }
  // 合并迁移防回潮：被并入 browser_navigation / browser_tabs / browser_history_bookmarks
  // / browser_resources / browser_downloads / browser_get_page_html 的旧工具名
  // 绝不得重新出现在注册表（旧名调用会绕过新参数矩阵并产生漂移）；
  // file_uploader / file_upload_getter 同理：上传能力已由 browser_upload
  // （scan + set_files）统一承接，旧名复活 = 双上传入口与后端取文件链路回潮
  for (const id of ['browser_navigate', 'browser_go_back_or_forward', 'wait_page_load',
    'browser_get_all_tabs', 'browser_switch_tab', 'browser_close_tab', 'browser_close_tabs',
    'browser_create_tab', 'browser_window',
    'quick_navigation', 'history_navigation', 'bookmark_navigation',
    'browser_search_history', 'browser_search_bookmarks',
    'browser_bookmark_create', 'browser_bookmark_delete',
    'resource_sniffer', 'resource_downloader',
    'start_download_interception', 'stop_download_interception',
    'list_captured_files', 'get_captured_file_by_id', 'clear_captured_files',
    'get_downloads_status', 'page-source',
    'browser_scroll', 'browser_wait_for_element',
    'file_uploader', 'file_upload_getter']) {
    check(toolRegistry.getTool(id) === undefined, `旧工具 ${id} 已删除（并入统一工具后不得回潮）`);
  }
  // 未声明字段的存在性防御：字段缺省（undefined）即为 false 语义
  check(toolRegistry.getTool('browser_interact')?.metadata.noVisionRecapture === undefined || toolRegistry.getTool('browser_interact')?.metadata.noVisionRecapture === false,
    '未声明豁免的工具按缺省 false 处理');
  // 笔记固定分区契约：与 plan 的分工路由 + 独立 XML 标签（三层分工见 note-prompt 文件头）
  const { NOTE_SYSTEM_PROMPT_SECTION } = await import('../../tools/note/note-prompt');
  check(NOTE_SYSTEM_PROMPT_SECTION.includes('note-workspace-guidelines'), '笔记分区使用独立 XML 标签');
  check(NOTE_SYSTEM_PROMPT_SECTION.includes('与 plan_tool 的分工'), '笔记分区含与计划的分工路由');
  check(NOTE_SYSTEM_PROMPT_SECTION.includes('选择口诀'), '笔记分区含无歧义选择口诀');
}

// ==================== 2b. 搜索工具契约（web_search 引擎 / platform_search 站点平台） ====================

{
  const { WebSearchTool, PlatformSearchTool, SEARCH_ENGINE_IDS, SEARCH_PLATFORM_IDS, SEARCH_TARGETS } = await import('../../tools/search');
  const tool = new WebSearchTool();
  const platformTool = new PlatformSearchTool();

  // —— 注册与目标面 ——
  check(toolRegistry.getTool('web_search') !== null, 'web_search 已注册');
  check(toolRegistry.getTool('platform_search') !== null, 'platform_search 已注册');
  check(toolRegistry.getTool('bilibili_search') === undefined, 'bilibili_search 已移出内置工具（改由官方插件提供）');
  eq(SEARCH_ENGINE_IDS.length, 2, '搜索引擎注册表共 2 个（bing / baidu）');
  eq(SEARCH_PLATFORM_IDS.length, 6, '站点平台注册表共 6 个');
  eq(SEARCH_ENGINE_IDS.length + SEARCH_PLATFORM_IDS.length, 8, '内置搜索目标合计 8 个（Bilibili 已迁移到插件）');
  check(
    !SEARCH_PLATFORM_IDS.includes('bilibili' as never),
    'Bilibili 不在站点平台枚举中（已迁移到插件）',
  );
  for (const id of [...SEARCH_ENGINE_IDS, ...SEARCH_PLATFORM_IDS]) {
    const target = SEARCH_TARGETS[id];
    check(
      typeof target.buildSearchUrl('q') === 'string' && target.buildSearchUrl('q').includes(encodeURIComponent('q')),
      `目标 ${id}: URL 模板含编码关键词`,
    );
    if (target.extractor.kind === 'script') {
      check(!!target.extractor.file && !!target.extractor.action, `目标 ${id}: script 通道配置完整`);
    } else {
      check(typeof target.extractor.func === 'function', `目标 ${id}: inline 通道有解析函数`);
    }
  }
  // 两个工具的 schema 各自对应自己的目标类别，互不串味
  type SearchSchemaProperty = { enum?: string[]; description?: string };
  const engineProps = tool.openaiSchema.function.parameters?.properties as Record<string, SearchSchemaProperty>;
  const platformProps = platformTool.openaiSchema.function.parameters?.properties as Record<string, SearchSchemaProperty>;
  eq(engineProps.engine?.enum, [...SEARCH_ENGINE_IDS], 'web_search 的 engine 枚举 = 搜索引擎清单');
  eq(platformProps.platform?.enum, [...SEARCH_PLATFORM_IDS], 'platform_search 的 platform 枚举 = 站点平台清单');
  check(
    !(platformProps.platform?.enum ?? []).includes('bilibili'),
    'platform_search 的枚举不含 bilibili（B 站已迁移到插件）',
  );
  check(
    engineProps.website === undefined && platformProps.engine === undefined,
    '旧参数名 website 已下线，两个工具各用自己的参数名',
  );
  // 参数描述 = 基类枚举清单 + 子类选择指引（paramDescription 曾是死字段，
  // 选择指引没进 schema——此断言防止再次出现「写了但没接上」）
  check(
    (engineProps.engine?.description ?? '').includes('baidu=百度') &&
      (engineProps.engine?.description ?? '').includes('偏百度'),
    'engine 参数描述含枚举清单与选择指引（子类指引已接入 schema）',
    engineProps.engine?.description,
  );
  check(
    (platformProps.platform?.description ?? '').includes('zhihu=知乎') &&
      (platformProps.platform?.description ?? '').includes('按问题性质选站点'),
    'platform 参数描述含枚举清单与选择指引（子类指引已接入 schema）',
    platformProps.platform?.description,
  );
  check(
    (tool.openaiSchema.function.description ?? '').includes('browser_navigation'),
    '工具描述明确声明自带导航（引用 browser_navigation）',
  );
  check(
    (tool.openaiSchema.function.description ?? '').includes('platform_search'),
    'web_search 描述点明站点检索走 platform_search（分工不靠模型猜）',
  );
  check(
    !(platformProps.platform?.description ?? '').includes('bilibili'),
    'platform_search 的参数清单不含 bilibili（该平台已彻底移出该工具）',
    platformProps.platform?.description,
  );
  check(tool.metadata.noVisionRecapture !== true, 'web_search 未标记 noVisionRecapture（搜索改变页面，视觉循环须重拍）');
  check(platformTool.metadata.noVisionRecapture !== true, 'platform_search 未标记 noVisionRecapture（同上）');

  // —— 参数防御（不触导航即返回错误） ——
  const badEngine = await tool.execute({ engine: 'google', query: 'x' });
  check(badEngine.success === false && /不支持的搜索引擎/.test(badEngine.error ?? '') && (badEngine.error ?? '').includes('baidu'), '未知引擎：报错并列出支持引擎', badEngine.error);
  const crossKind = await tool.execute({ engine: 'zhihu', query: 'x' });
  check(crossKind.success === false && /不支持的搜索引擎/.test(crossKind.error ?? ''), '引擎工具不接站点平台（跨类枚举被拒）', crossKind.error);
  const crossKind2 = await platformTool.execute({ platform: 'bing', query: 'x' });
  check(crossKind2.success === false && /不支持的站点平台/.test(crossKind2.error ?? '') && (crossKind2.error ?? '').includes('zhihu'), '站点工具不接搜索引擎（跨类枚举被拒）', crossKind2.error);
  const platformRejectsBilibili = await platformTool.execute({ platform: 'bilibili', query: 'x' });
  check(
    platformRejectsBilibili.success === false && /不支持的站点平台/.test(platformRejectsBilibili.error ?? ''),
    'platform_search 拒绝 bilibili 平台（已彻底移出该工具）',
    platformRejectsBilibili.error,
  );
  const badQuery = await tool.execute({ engine: 'bing', query: '   ' });
  check(badQuery.success === false && /query 必填/.test(badQuery.error ?? ''), '空白 query：报错');
  const badShape = await tool.execute('not-an-object');
  check(badShape.success === false, '非对象参数：报错');
  const badLength = await tool.execute({ engine: 'bing', query: 'x'.repeat(301) });
  check(badLength.success === false && /query 过长/.test(badLength.error ?? ''), '超长 query：报错');

  // —— 行为用例：可控桩替换（导航 + 解析两条通道） ——
  const chromeStub = (globalThis as Record<string, unknown>).chrome as Record<string, unknown>;
  const tabsStub = chromeStub.tabs as Record<string, unknown>;
  const scriptingStub = chromeStub.scripting as Record<string, unknown>;
  const originalTabs = { ...tabsStub };
  const originalExecuteScript = scriptingStub.executeScript;
  const originalSetTimeout = globalThis.setTimeout;
  // 压缩等待节奏：waitTime 归零、加载轮询即时
  const fastTimeout = ((fn: () => void, ms?: number) => originalSetTimeout(fn, Math.min(ms ?? 0, 1))) as typeof setTimeout;
  try {
    let lastCreatedTabId = 0;
    let pageUrl = 'https://www.bing.com/search?q=test';
    let pageStatus = 'complete';
    let inlineResult: unknown[] = [];
    let messageResponse: unknown;
    tabsStub.create = (async (props: { url?: string }) => {
      lastCreatedTabId = 77;
      pageUrl = props.url ?? pageUrl;
      return { id: lastCreatedTabId, url: props.url };
    }) as typeof tabsStub.create;
    tabsStub.update = (async (tabId: number, props: { url?: string }) => {
      pageUrl = props.url ?? pageUrl;
      return { id: tabId, url: pageUrl };
    }) as typeof tabsStub.update;
    tabsStub.get = (async (tabId: number) => {
      if (tabId !== 1 && tabId !== 77) throw new Error('tab gone');
      return { id: tabId, url: pageUrl, status: pageStatus };
    }) as typeof tabsStub.get;
    tabsStub.sendMessage = (async () => messageResponse) as typeof tabsStub.sendMessage;
    scriptingStub.executeScript = (async () => [{ result: inlineResult }]) as typeof scriptingStub.executeScript;
    globalThis.setTimeout = fastTimeout as typeof globalThis.setTimeout;

    // 1) inline 通道（bing）：导航成功 + 解析成功 + 两部分封装
    inlineResult = [{ title: 'A', link: 'https://a', description: 'd' }];
    const ok = await tool.execute({ engine: 'bing', query: 'test', waitTime: 0 });
    check(ok.success === true, 'inline: 整体 success');
    const okData = ok.data as { engine?: string; website?: string; navigation: { success: boolean; url: string; tabId: number }; results: { success: boolean; count: number; markdown?: string } };
    check(okData.engine === 'bing' && okData.website === undefined, 'inline: data 用 engine 字段（旧 website 已下线）', okData);
    check(okData.navigation.success === true && okData.navigation.url === 'https://www.bing.com/search?q=test' && okData.navigation.tabId === 77, 'inline: navigation 封装含当前网址与 tabId', okData.navigation);
    check(okData.results.success === true && okData.results.count === 1, 'inline: results 含条目计数');
    check(okData.results.markdown === undefined, 'inline: data.results 不含 markdown（单份契约，防引擎序列化双份）');
    const okContent = (ok.content as Array<{ text?: string }>)[0]?.text ?? '';
    check(okContent.includes('| title |') && okContent.includes('https://a'), 'inline: content 携带唯一一份 Markdown 表', okContent.slice(0, 80));
    check(
      !okContent.includes('credibility') && !('credibility' in (okData.results as Record<string, unknown>)),
      'inline: 结果不再带可信度分级列（改由模型按域名自行判断）',
    );
    check(
      !('items' in (okData.results as Record<string, unknown>)),
      'inline: data.results 不重复条目本体（条目只在 content 的表里出现一次）',
    );
    check(
      (tool.openaiSchema.function.description ?? '').includes('域名'),
      '工具描述要求模型按来源域名判断可信度',
    );

    // 2) 解析失败不拖垮导航封装（inline 抛错）
    scriptingStub.executeScript = (async () => { throw new Error('CSP blocked'); }) as typeof scriptingStub.executeScript;
    const parseFail = await tool.execute({ engine: 'bing', query: 'test', waitTime: 0 });
    check(parseFail.success === true, '解析失败: 整体仍 success（导航事实不被吞）');
    const parseFailData = parseFail.data as { navigation: { success: boolean }; results: { success: boolean; hint?: string } };
    check(parseFailData.navigation.success === true, '解析失败: navigation 仍成功');
    check(parseFailData.results.success === false && /read_website/.test(parseFailData.results.hint ?? ''), '解析失败: 提示自行解析', parseFailData.results.hint);

    // 3) script 通道（zhihu）：注入 + sendMessage 契约（站点平台走 platform_search）
    scriptingStub.executeScript = (async () => undefined) as typeof scriptingStub.executeScript;
    messageResponse = { status: 'success', data: [{ title: 'T', link: 'https://z' }] };
    const scriptOk = await platformTool.execute({ platform: 'zhihu', query: 'test', waitTime: 0 });
    const scriptOkData = scriptOk.data as { platform?: string; results: { success: boolean; count: number } };
    check(scriptOk.success === true && scriptOkData.results.success === true && scriptOkData.results.count === 1, 'script: 通道契约解析成功');
    check(scriptOkData.platform === 'zhihu', 'script: data 用 platform 字段回传目标', scriptOkData);
    messageResponse = { status: 'error', message: '页面结构变化' };
    const scriptErr = await platformTool.execute({ platform: 'zhihu', query: 'test', waitTime: 0 });
    const scriptErrData = scriptErr.data as { navigation: { success: boolean }; results: { success: boolean } };
    check(scriptErr.success === true && scriptErrData.navigation.success === true && scriptErrData.results.success === false, 'script: 内容脚本报错时仅 results 失败');

    // 4) 空结果：success + 提示
    messageResponse = { status: 'success', data: [] };
    const empty = await platformTool.execute({ platform: 'csdn', query: 'test', waitTime: 0 });
    const emptyData = empty.data as { results: { success: boolean; count: number; hint?: string } };
    check(emptyData.results.success === true && emptyData.results.count === 0 && /read_website/.test(emptyData.results.hint ?? ''), '空结果: success=true 且提示自行确认');

    // 5) 导航硬失败（新标签页创建后即消失）
    tabsStub.create = (async () => ({ id: 88 })) as typeof tabsStub.create;
    const navFail = await tool.execute({ engine: 'baidu', query: 'test', waitTime: 0 });
    check(navFail.success === false && /导航失败/.test(navFail.error ?? ''), '导航失败: 整体报错', navFail.error);
    const navFailData = navFail.data as { navigation: { success: boolean } };
    check(navFailData.navigation.success === false, '导航失败: navigation 如实封装');

    // 6) currentTab 模式（newTab=false）复用标签页 1
    tabsStub.create = (async (props: { url?: string }) => { lastCreatedTabId = 77; pageUrl = props.url ?? pageUrl; return { id: 77, url: props.url }; }) as typeof tabsStub.create;
    scriptingStub.executeScript = (async () => [{ result: inlineResult }]) as typeof scriptingStub.executeScript;
    pageUrl = 'https://www.bing.com/search?q=test';
    const currentTab = await tool.execute({ engine: 'bing', query: 'test', newTab: false, waitTime: 0 });
    const currentTabData = currentTab.data as { navigation: { tabId: number; newTab: boolean } };
    check(currentTabData.navigation.tabId === 1 && currentTabData.navigation.newTab === false, 'newTab=false: 复用当前标签页', currentTabData.navigation);

    // 7) 加载超时=软失败：navigation.success 仍为 true、status='timeout' 带 note，解析照常进行
    pageStatus = 'loading';
    inlineResult = [{ title: 'B', link: 'https://b' }];
    const slowLoad = await tool.execute({ engine: 'bing', query: 'test', waitTime: 0 });
    const slowData = slowLoad.data as { navigation: { success: boolean; status: string; note?: string }; results: { success: boolean; count: number } };
    check(
      slowLoad.success === true && slowData.navigation.success === true && slowData.navigation.status === 'timeout' && !!slowData.navigation.note,
      '加载超时: navigation 软失败如实上报（不判死）',
      slowData.navigation,
    );
    check(slowData.results.success === true && slowData.results.count === 1, '加载超时: 解析照常进行');
    pageStatus = 'complete';
  } finally {
    Object.assign(tabsStub, originalTabs);
    scriptingStub.executeScript = originalExecuteScript;
    globalThis.setTimeout = originalSetTimeout;
  }
}

// ==================== 2b2. 搜索工具执行细节（waitTime 生效 / 中止收敛 / 标签页回报 / 失败通道） ====================

{
  const { WebSearchTool, SEARCH_TARGETS, SEARCH_TARGET_IDS, SEARCH_ENGINE_IDS, SEARCH_PLATFORM_IDS } = await import('../../tools/search');
  const tool = new WebSearchTool();

  // —— 注册表与 id 数组的一致性：新增目标若只登记进注册表而漏进数组，
  //    工具枚举取不到它 = 静默不可达（类型系统查不出，只能靠契约测试守住） ——
  eq(
    [...SEARCH_ENGINE_IDS, ...SEARCH_PLATFORM_IDS].sort(),
    Object.keys(SEARCH_TARGETS).sort(),
    '两个 id 数组的并集与注册表键完全一致（新增目标不得漏登记）',
  );
  eq(
    [...SEARCH_TARGET_IDS],
    [...SEARCH_ENGINE_IDS, ...SEARCH_PLATFORM_IDS],
    'SEARCH_TARGET_IDS 与两个 id 数组的并集一致（派生常量不得漂移）',
  );

  const chromeStub = (globalThis as Record<string, unknown>).chrome as Record<string, unknown>;
  const tabsStub = chromeStub.tabs as Record<string, unknown>;
  const scriptingStub = chromeStub.scripting as Record<string, unknown>;
  const originalTabs = { ...tabsStub };
  const originalExecuteScript = scriptingStub.executeScript;
  const originalSetTimeout = globalThis.setTimeout;
  try {
    let createCalls = 0;
    let tabStatus = 'complete';
    const createdTabId = 91;
    tabsStub.create = (async (props: { url?: string }) => {
      createCalls += 1;
      return { id: createdTabId, url: props.url };
    }) as typeof tabsStub.create;
    tabsStub.update = (async () => ({ id: createdTabId, url: 'https://www.bing.com/search?q=t' })) as typeof tabsStub.update;
    tabsStub.get = (async () => ({ id: createdTabId, url: 'https://www.bing.com/search?q=t', status: tabStatus })) as typeof tabsStub.get;
    scriptingStub.executeScript = (async () => [{ result: [{ title: 'A', link: 'https://a' }] }]) as typeof scriptingStub.executeScript;

    // 1) waitTime 真的生效：记录每次 setTimeout 请求的时长
    const delays: number[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return originalSetTimeout(fn, 0);
    }) as typeof globalThis.setTimeout;
    const waited = await tool.execute({ engine: 'bing', query: 't', waitTime: 500 });
    check(waited.success === true, 'waitTime 用例：搜索成功', waited);
    check(delays.includes(500), 'waitTime=500 真的额外等待了 500ms（参数不是摆设）', delays);

    // 2) 调用前已中断 → 不发起任何导航，返回可读的取消失败
    const abortBefore = new AbortController();
    abortBefore.abort();
    createCalls = 0;
    const abortedEarly = await tool.execute(
      { engine: 'bing', query: 't', waitTime: 0 },
      { signal: abortBefore.signal },
    );
    check(
      abortedEarly.success === false && /搜索已取消/.test(abortedEarly.error ?? ''),
      '调用前被中断：返回可读的取消失败',
      abortedEarly.error,
    );
    check(createCalls === 0, '调用前被中断：不发起任何导航（不留下无意义的标签页）', createCalls);

    // 3) 加载等待期间被中断 → 立即收敛，不再继续解析
    const abortDuring = new AbortController();
    tabStatus = 'loading';
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (!abortDuring.signal.aborted) abortDuring.abort();
      return originalSetTimeout(fn, 0);
    }) as typeof globalThis.setTimeout;
    const abortedDuring = await tool.execute(
      { engine: 'bing', query: 't', waitTime: 0 },
      { signal: abortDuring.signal },
    );
    check(
      abortedDuring.success === false && /搜索已取消/.test(abortedDuring.error ?? ''),
      '加载等待期间被中断：立即收敛并给出可读原因',
      abortedDuring.error,
    );
    tabStatus = 'complete';

    // 4) 标签页回报：宿主据此把页面高亮/引用指向真实标签页
    globalThis.setTimeout = ((fn: () => void) => originalSetTimeout(fn, 0)) as typeof globalThis.setTimeout;
    const reported: number[] = [];
    const reportedResult = await tool.execute(
      { engine: 'bing', query: 't', waitTime: 0 },
      { onTabTarget: (id: number) => { reported.push(id); } },
    );
    check(
      reportedResult.success === true && reported.includes(createdTabId),
      '导航完成后回报目标标签页（onTabTarget）',
      reported,
    );

    // 5) 导航失败：失败原因在 content（primary='content'），data 保留导航事实
    tabsStub.create = (async () => { throw new Error('标签页创建失败（模拟）'); }) as typeof tabsStub.create;
    const navFail = await tool.execute({ engine: 'bing', query: 't', waitTime: 0 });
    check(navFail.success === false && navFail.primary === 'content', '导航失败：声明 primary=content（失败原因即正题）', navFail.primary);
    const failText = (navFail.content as Array<{ text?: string }>)[0]?.text ?? '';
    check(/导航失败/.test(failText) && /标签页创建失败/.test(failText), '导航失败：可读原因随 content 回传', failText);
    check(
      (navFail.data as { navigation?: { success?: boolean } })?.navigation?.success === false,
      '导航失败：data 保留 navigation 事实',
      navFail.data,
    );

  } finally {
    Object.assign(tabsStub, originalTabs);
    scriptingStub.executeScript = originalExecuteScript;
    globalThis.setTimeout = originalSetTimeout;
  }
}

// ==================== 2c. 百度结果解析器（实测 DOM 回归） ====================

{
  // 实测驱动（2026-11 百度 SERP F12 实测）的类名形态回归：稳定前缀_hash 轮换类、
  // mu 直链与桩/伪域名、错位污染归一。以 func.toString() 在干净作用域求值，
  // 等价 chrome.scripting 的序列化注入——同时验证自包含约束（闭包引用在
  // 页面上下文会直接丢失，此处即抛 ReferenceError）。
  const { JSDOM } = await import('jsdom');
  const { SEARCH_TARGETS } = await import('../../tools/search/search-targets');
  type BaiduRow = { title: string; link: string; description: string; source: string; time: string };

  const baiduHtml = `<!DOCTYPE html><body><div id="content_left">
    <div class="c-container" id="1" tpl="jr_quote">
      <h3><a href="http://www.baidu.com/link?url=quoteRedirect">英特尔[INTC]美股实时行情 - FinScope</a></h3>
      <span class="cur-num_TBaK4">56.28</span>
      <span class="cur-range_1Zt06">-4.66</span>
      <span class="cur-ratio_4l3tZ">-7.71%</span>
      <span class="update_6yJgf">收盘</span>
    </div>
    <div class="c-container" id="2" tpl="www_index" mu="https://quote.eastmoney.com/us/INTC.html?Market=NASDAQ">
      <h3><a href="http://www.baidu.com/link?url=wwwRedirect">英特尔(INTC)最新价格_行情_走势图—东方财富网</a></h3>
      <div class="content_MUfFD">东方财富网为您提供英特尔股票行情走势分析</div>
      <span class="source-text_1w-M9">东方财富网</span>
      <span class="prefix-time_650Xx">2天前</span>
    </div>
    <div class="c-container" id="3" tpl="recommend_list" mu="http://28608.recommend_list.baidu.com">
      <h3><a href="/s?wd=recommend">大家还在搜</a></h3>
      <span class="item_3WKCf">英特尔股票</span>
    </div>
    <div class="c-container" id="4" tpl="rel_base_realtime" mu="https://www.baidu.com/s?tn=news&rtt=1&wd=x">
      <h3><a href="http://www.baidu.com/link?url=relRedirect">英特尔股价大跌 最新相关信息</a></h3>
      <span class="cosc-source-text">东方财富网\n前天12:22</span>
    </div>
    <div class="c-container" id="5" tpl="www_index" mu="http://nourl.ubs.baidu.com/nourl">
      <h3><a href="http://www.baidu.com/link?url=stubRedirect">标题五</a></h3>
      <span class="c-color-gray2">12小时前东方财富独家</span>
    </div>
    <div class="c-container" id="6" tpl="www_index" mu="http://28608.recommend_list.baidu.com">
      <h3><a href="/s?wd=relative">标题六</a></h3>
    </div>
    <div class="c-container" id="7" tpl="www_index">
      <h3><a href="http://www.baidu.com/link?url=legacyRedirect">标题七</a></h3>
      <div class="c-abstract">旧版摘要结构仍然需要兼容。</div>
      <span class="c-color-gray2">来源识别不出的时间词</span>
    </div>
  </div></body>`;

  const dom = new JSDOM(baiduHtml, { url: 'https://www.baidu.com/s?wd=test' });
  const savedDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  (globalThis as Record<string, unknown>).document = dom.window.document;
  let rows: BaiduRow[] = [];
  try {
    const extractor = SEARCH_TARGETS.baidu.extractor;
    check(extractor.kind === 'inline' && typeof extractor.func === 'function', '百度解析器为 inline 通道且有解析函数');
    if (extractor.kind === 'inline' && extractor.func) {
      try {
        const fn = (0, eval)('(' + extractor.func.toString() + ')') as () => BaiduRow[];
        rows = fn();
        check(true, '百度解析器在干净作用域求值并执行（自包含）');
      } catch (error) {
        check(false, '百度解析器在干净作用域求值并执行（自包含）', error);
      }
    }
  } finally {
    if (savedDoc) Object.defineProperty(globalThis, 'document', savedDoc);
    else delete (globalThis as Record<string, unknown>).document;
  }

  eq(rows.length, 6, '解析出 6 条（「大家还在搜」UI 卡剔除）', rows.map(r => r.title));
  const pick = (needle: string): BaiduRow | undefined => rows.find(r => r.title.includes(needle));

  const quote = pick('FinScope');
  check(
    quote?.description.includes('56.28') === true && quote?.description.includes('-7.71%') === true,
    '行情卡：现价与涨跌幅并入描述',
    quote?.description,
  );
  check(
    quote?.link === 'http://www.baidu.com/link?url=quoteRedirect',
    '行情卡：无 mu → 落回跳转串',
    quote?.link,
  );

  const www = pick('最新价格_行情_走势图');
  check(
    www?.link === 'https://quote.eastmoney.com/us/INTC.html?Market=NASDAQ',
    '网页卡：mu 校验通过 → 真实直链（可信度可按域名判断）',
    www?.link,
  );
  check(www?.description.includes('行情走势分析') === true, '网页卡：哈希轮换类摘要命中', www?.description);
  check(www?.source === '东方财富网' && www?.time === '2天前', '网页卡：来源与时间命中', { source: www?.source, time: www?.time });

  check(!rows.some(r => r.title === '大家还在搜'), 'recommend_list UI 卡剔除');

  const rel = pick('最新相关信息');
  check(
    rel?.link === 'https://www.baidu.com/s?tn=news&rtt=1&wd=x',
    '聚合卡：非桩 mu 保留（可导航的内部聚合页）',
    rel?.link,
  );
  check(rel?.source === '东方财富网' && rel?.time === '前天12:22', '聚合卡：来源与时间同节点 → 拆分归一', rel);

  const stub = pick('标题五');
  check(stub?.link === 'http://www.baidu.com/link?url=stubRedirect', '桩 mu（nourl.ubs）→ 落回跳转串', stub?.link);
  check(stub?.time === '12小时前', '时间错位文本归一为可识别前缀', stub?.time);

  const relHref = pick('标题六');
  check(
    relHref?.link === 'https://www.baidu.com/s?wd=relative',
    '伪域名 mu（recommend_list）→ 落回跳转串且相对 href 解析为绝对地址',
    relHref?.link,
  );

  const legacy = pick('标题七');
  check(legacy?.description.includes('旧版摘要结构') === true, '旧版 c-abstract 摘要兼容', legacy?.description);
  check(legacy?.time === '', '无法识别的时间清空（不回传错位文本）', legacy?.time);
}

// ==================== 3. 测试面板目录对齐 ====================

{
  const registered = new Set(toolRegistry.getToolIds());
  const catalogNames = new Set<string>();
  for (const category of catalogCategories) {
    check(!!category.id && !!category.name, `目录分类 ${category.id ?? '?'} 有 id/name`);
    for (const tool of category.tools) {
      check(
        registered.has(tool.name),
        `目录工具 ${tool.name}（分类 ${category.id}）已注册`,
      );
      check(!catalogNames.has(tool.name), `目录工具 ${tool.name} 未在多个分类中重复登记`);
      catalogNames.add(tool.name);
      if (tool.version !== undefined) {
        check(/^\d+\.\d+\.\d+$/.test(tool.version), `目录工具 ${tool.name} 版本号格式`, tool.version);
      }
    }
  }
}

// ==================== 4. 文档防漂移（TOOL_REGISTRATION_STATUS.md） ====================

{
  const docPath = path.join(process.cwd(), 'tools', 'TOOL_REGISTRATION_STATUS.md');
  const doc = readFileSync(docPath, 'utf8');
  const registered = new Set(toolRegistry.getToolIds());
  const registryCategories = Object.keys(toolRegistry.getStats().categories);

  const rowRegex = /^\| ([A-Za-z][\w-]*) \| (\d+) \| (.+?) \|\s*$/gm;
  const docCategories = new Map<string, { count: number; names: string[] }>();
  let match: RegExpExecArray | null;
  while ((match = rowRegex.exec(doc)) !== null) {
    const [, category, countText, cell] = match;
    const names = Array.from(cell.matchAll(/`([^`]+)`/g), m => m[1]);
    docCategories.set(category, { count: Number(countText), names });
  }

  check(docCategories.size > 0, '文档分类表可被解析');

  let docTotal = 0;
  for (const [category, row] of docCategories) {
    eq(row.count, row.names.length, `文档 ${category} 行的数量与名称数一致`);
    docTotal += row.count;
    for (const name of row.names) {
      check(registered.has(name), `文档 ${category} 行的工具 ${name} 已注册`);
    }
  }

  // 分类集合双向一致（注册表新增分类而文档漏登记 = 失败）
  for (const category of registryCategories) {
    check(docCategories.has(category), `注册表分类 ${category} 在文档中有对应行`);
  }
  for (const category of docCategories.keys()) {
    check(registryCategories.includes(category), `文档分类 ${category} 在注册表中真实存在`);
  }

  // 每行数量与注册表该分类实际数量一致
  const stats = toolRegistry.getStats().categories;
  for (const [category, row] of docCategories) {
    if (stats[category] !== undefined) {
      eq(row.count, stats[category], `文档 ${category} 行数量与注册表一致`);
    }
  }

  const headerMatch = doc.match(/共 (\d+) 个/);
  check(!!headerMatch, '文档含工具总数声明');
  if (headerMatch) {
    eq(Number(headerMatch[1]), docTotal, '文档总数声明 = 各分类数量之和');
    eq(docTotal, toolRegistry.getAll().length, '文档总数 = 注册表实际总数');
  }
}

// ==================== 5. TOOL_NAMES 规范名对齐 ====================

{
  const registered = new Set(toolRegistry.getToolIds());
  // browser_set_zoom 没有注册工具，由 tools-manager-listener 内联处理
  const inlineHandled = new Set(['browser_set_zoom']);
  for (const [key, value] of Object.entries(TOOL_NAMES.BROWSER)) {
    check(
      registered.has(value) || inlineHandled.has(value),
      `TOOL_NAMES.BROWSER.${key}（${value}）指向已注册工具或内联处理消息`,
    );
  }
}

// ==================== 6. 数据暂存区行为 ====================

{
  const MB = 1024 * 1024;

  // 形态分析：对象数组
  const records = await dataRefStore.save(
    [
      { name: '甲', price: 1, tags: ['a'] },
      { name: '乙', price: 2 },
    ],
    '样本',
  );
  check(records.ok, '保存对象数组成功');
  if (records.ok) {
    eq(records.meta.kind, 'records', '对象数组识别为 records');
    eq(records.meta.rowCount, 2, 'records 行数');
    eq(records.meta.fields, ['name', 'price', 'tags'], 'records 字段并集按首见顺序');
    eq(records.meta.label, '样本', '标签透传');
    check(typeof records.meta.preview === 'string' && records.meta.preview.length > 0, 'records 预览存在');
  }

  // 形态分析：二维数组
  const matrix = await dataRefStore.save([[1, 2], [3, 4], [5, 6]]);
  check(matrix.ok, '保存二维数组成功');
  if (matrix.ok) {
    eq(matrix.meta.kind, 'matrix', '二维数组识别为 matrix');
    eq(matrix.meta.rowCount, 3, 'matrix 行数');
    eq(matrix.meta.cols, 2, 'matrix 列数');
  }

  // 非法 JSON：拒绝且不产生任何副作用
  const bad = await dataRefStore.saveJson('{not-json');
  check(!bad.ok, '非法 JSON 被拒绝');
  if (!bad.ok) check(bad.reason.includes('不是合法 JSON'), '非法 JSON 错误可读', bad.reason);

  // 不可序列化值（顶层函数）：如实报错而非静默存 null
  const fn = await dataRefStore.save(() => 1);
  check(!fn.ok, '顶层函数值被拒绝');
  if (!fn.ok) check(fn.reason.includes('没有 JSON 形态'), '函数值错误信息可读', fn.reason);

  // undefined：明确提示
  const undef = await dataRefStore.save(undefined);
  check(!undef.ok, 'undefined 被拒绝');

  // —— 回归守卫：容量淘汰必须发生在 JSON 校验成功之后 ——
  // 先落一条 ~5MB 的有效批次，再提交一条 ~5MB 的非法 JSON：
  // 若先淘汰后校验，旧批次会被这条最终被拒绝的数据误删
  await dataRefStore.remove('all');
  const bigValid = JSON.stringify({ data: 'x'.repeat(5 * MB) });
  const savedBig = await dataRefStore.saveJson(bigValid, '大批次');
  check(savedBig.ok, '5MB 有效批次保存成功');
  const bigInvalid = `{"broken": "${'y'.repeat(5 * MB)}`;
  const rejectedBig = await dataRefStore.saveJson(bigInvalid, '坏批次');
  check(!rejectedBig.ok, '5MB 非法 JSON 被拒绝');
  const listAfter = await dataRefStore.list();
  check(
    listAfter.some(m => m.label === '大批次'),
    '非法大 JSON 不得误删已存批次（淘汰在解析成功之后）',
    listAfter.map(m => m.label),
  );

  // 容量守卫：总容量 8MB，超出时淘汰最旧批次
  const anotherBig = JSON.stringify({ data: 'z'.repeat(5 * MB) });
  const savedAnother = await dataRefStore.saveJson(anotherBig, '新大批次');
  check(savedAnother.ok, '容量守卫下新批次仍能写入');
  const listAfterEvict = await dataRefStore.list();
  check(
    !listAfterEvict.some(m => m.label === '大批次') &&
      listAfterEvict.some(m => m.label === '新大批次'),
    '超容量时按最旧淘汰（旧的大批次被顶掉）',
    listAfterEvict.map(m => m.label),
  );

  // 单条目超限：拒绝
  await dataRefStore.remove('all');
  const tooBig = await dataRefStore.saveJson(`{"d":"${'x'.repeat(8 * MB + 64)}"}`);
  check(!tooBig.ok, '超过单条目上限被拒绝');
  if (!tooBig.ok) check(tooBig.reason.includes('超过暂存上限'), '超限错误可读', tooBig.reason);

  // 引用加载器（治理动作已上移工具层：refs → collectRowParts，产物为结果文件）
  await dataRefStore.remove('all');
  const b1 = await dataRefStore.save([{ id: 1 }], '页1');
  const b2 = await dataRefStore.save([{ id: 2 }], '页2');
  check(b1.ok && b2.ok, '两批数据保存成功');
  if (b1.ok && b2.ok) {
    const collected = await dataRefStore.collectRowParts([b1.meta.id, b2.meta.id], '合并');
    check(collected.ok, '引用加载成功');
    if (collected.ok) {
      eq(collected.parts.length, 2, '加载两个行数组');
      eq(collected.sources.length, 2, '携带来源元数据（by 校验用）');
    }
    const missing = await dataRefStore.collectRowParts(['zzzzzzzz'], '合并');
    check(!missing.ok, '加载不存在的引用被拒绝');
    if (!missing.ok) check(missing.reason.includes('不存在或已过期'), '缺失引用错误可读', missing.reason);
  }

  // 非数组批次（value 形态）不能作为行源
  const scalarBatch = await dataRefStore.save({ total: 1 });
  if (scalarBatch.ok) {
    const notRows = await dataRefStore.collectRowParts([scalarBatch.meta.id], '合并');
    check(!notRows.ok, '单值批次被行加载器拒绝');
    if (!notRows.ok) check(notRows.reason.includes('不是数组数据'), '非数组错误可读', notRows.reason);
  }

  // 删除：单个 / 全部
  const beforeDelete = (await dataRefStore.list()).length;
  const delAll = await dataRefStore.remove('all');
  eq(delAll, beforeDelete, 'delete all 清空并返回数量');
  eq((await dataRefStore.list()).length, 0, '清空后列表为空');
}

// ==================== 7. Element reference / snapshot integration ====================
type AnyRecord = Record<string, any>;
function dataOf(result: { data?: AnyRecord }): AnyRecord { return result.data ?? {}; }
const { testElementInteraction } = await import('./element-interaction.test');
await testElementInteraction(check, eq);

// ==================== 11. browser_dom_explore DOM 关系探索 ====================

const { testDomExplore } = await import('./dom-explore.test');
await testDomExplore(check, eq);
const { testTextAutomation } = await import('./text-automation.test');
await testTextAutomation(check, eq);
const { testBrowserInput } = await import('./browser-input.test');
await testBrowserInput(check, eq);
const { testBrowserUpload } = await import('./browser-upload.test');
await testBrowserUpload(check, eq);

// ==================== 8. 注入荷载：序列化自包含 + 真实 DOM 行为 ====================

{
  const { JSDOM } = await import('jsdom');
  const { elementScanPayload } = await import('../../tools/automation/shared/element-scan-payload');
  const { domActionPayload } = await import('../../tools/browser/dom-action-payload');

  // —— 模拟 chrome.scripting 的序列化：函数源码只能在「全局作用域」求值执行 ——
  // 若函数体引用了任何模块级标识符（闭包逃逸），这里会直接 ReferenceError。
  const serializedScan = (0, eval)(`(${elementScanPayload.toString()})`) as typeof elementScanPayload;
  const serializedEnhance = (0, eval)(`(${domActionPayload.toString()})`) as typeof domActionPayload;
  check(typeof serializedScan === 'function', '扫描荷载序列化后可求值为函数');
  check(typeof serializedEnhance === 'function', '操作荷载序列化后可求值为函数');

  // —— 全局环境安装（jsdom 页面全局对象），用后恢复 ——
  const GLOBAL_KEYS = [
    'document', 'window', 'Node', 'Element', 'XPathResult', 'CSS', 'MouseEvent', 'Event', 'getComputedStyle',
  ] as const;
  const savedGlobals = GLOBAL_KEYS.map(key => ({
    key,
    had: Object.prototype.hasOwnProperty.call(globalThis, key),
    value: (globalThis as Record<string, unknown>)[key],
  }));
  const restoreGlobals = (): void => {
    for (const item of savedGlobals) {
      if (item.had) (globalThis as Record<string, unknown>)[item.key] = item.value;
      else delete (globalThis as Record<string, unknown>)[item.key];
    }
  };

  /** 解析 data-rect="x,y,w,h" 为矩形（未标注元素返回零矩形 = 不可见/不命中） */
  function parseRect(el: Element): DOMRect {
    const raw = el.getAttribute('data-rect');
    let left = 0, top = 0, width = 0, height = 0;
    if (raw) {
      const parts = raw.split(',').map(Number);
      if (parts.length === 4 && parts.every(n => Number.isFinite(n))) {
        [left, top, width, height] = parts;
      }
    }
    return {
      left, top, width, height,
      right: left + width, bottom: top + height, x: left, y: top,
      toJSON: () => `${left},${top},${width},${height}`,
    };
  }

  /**
   * 构建一套注入环境：安装全局对象、把布局（getBoundingClientRect/getClientRects）
   * 与命中测试（elementFromPoint）覆写为 data-rect 驱动的可断言实现，
   * 并提供可登记的 document.evaluate 桩（jsdom 不实现 XPath）。
   */
  function installDom(html: string): { doc: Document; xpathStub: Map<string, Element[]>; restore: () => void } {
    const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`, {
      pretendToBeVisual: true,
      url: 'https://fixture.example/page',
    });
    const win = dom.window;
    const doc = win.document;

    win.Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      return parseRect(this);
    };
    win.Element.prototype.getClientRects = function (this: Element): DOMRectList {
      const rect = parseRect(this);
      const list = rect.width > 0 && rect.height > 0 ? [rect] : [];
      return list as unknown as DOMRectList;
    };
    // 命中测试：返回包含该点且文档序最靠后的 data-rect 元素（近似「最上层」）
    (doc as unknown as { elementFromPoint(x: number, y: number): Element | null }).elementFromPoint = (x, y) => {
      let hit: Element | null = null;
      for (const el of Array.from(doc.querySelectorAll('[data-rect]'))) {
        const r = parseRect(el);
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) hit = el;
      }
      return hit;
    };
    // xpath 桩：按表达式登记命中节点；未登记的表达式一律抛错，
    // 用于覆盖「非法 XPath → 带模式化示例的可读错误」分支
    const xpathStub = new Map<string, Element[]>();
    (doc as unknown as { evaluate(expr: string): { snapshotLength: number; snapshotItem(i: number): Node | null } }).evaluate = (expr) => {
      const nodes = xpathStub.get(expr);
      if (!nodes) throw new Error(`invalid xpath (test stub): ${expr}`);
      return { snapshotLength: nodes.length, snapshotItem: i => nodes[i] ?? null };
    };

    const g = globalThis as Record<string, unknown>;
    g.document = doc;
    g.window = win;
    g.Node = win.Node;
    g.Element = win.Element;
    g.XPathResult = { ORDERED_NODE_SNAPSHOT_TYPE: 7 };
    // jsdom 可能未实现 CSS.escape（inputs 描述链的 label[for] 选择需要），做兼容兜底
    g.CSS = (win as unknown as { CSS?: { escape?: (s: string) => string } }).CSS && typeof win.CSS.escape === 'function'
      ? win.CSS
      : { escape: (s: string) => s.replace(/([^A-Za-z0-9_-])/g, '\\$1') };
    g.MouseEvent = win.MouseEvent;
    g.Event = win.Event;
    g.getComputedStyle = (el: Element) => win.getComputedStyle(el);

    return {
      doc,
      xpathStub,
      restore: () => {
        restoreGlobals();
        win.close();
      },
    };
  }

  const FIXTURE_BODY = `
    <div id="app">
      <button id="loginBtn" data-rect="10,10,80,30">登录</button>
      <a href="https://example.com/report.pdf" data-rect="10,60,120,30">下载报告</a>
      <div class="toolbar" id="toolbar" data-rect="10,105,300,45"><button id="saveBtn" data-rect="20,115,80,30">保存</button></div>
      <input type="text" name="keyword" placeholder="搜索关键词" data-rect="10,160,150,30">
      <select id="sel" data-rect="10,200,100,30"><option value="a">选项A</option></select>
      <textarea id="memo" data-rect="10,240,150,60"></textarea>
    </div>`;

  try {
    const envA = installDom(FIXTURE_BODY);
    try {
      // —— buttons 模式：采集范围、下载识别、类型判定、评分排序 ——
      const buttons = serializedScan('buttons', '', '');
      const cssOf = (id: string) => {
        const el = (envA.doc as any).__agentNexusReferences.resolve(id) as Element;
        return el.id ? '#' + el.id : el.localName;
      };
      const ref = (css: string): string => {
        const node = envA.doc.querySelector(css)!;
        return (envA.doc as any).__agentNexusReferences.register(node);
      };
      eq(buttons.error, undefined, 'buttons 模式无错误');
      // 排序依据评分：a(下载 +50) 与 saveBtn(「保存」命中下载文本启发式 +50) 并列最高，
      // 按文档序稳定排在其后的是 90 分的 loginBtn
      eq(
        buttons.elements.map(e => cssOf(e.elementId)),
        ['a', '#saveBtn', '#loginBtn'],
        'buttons 模式精确采集 3 个可点击元素并按评分排序（输入控件不混入）',
      );
      check(typeof buttons.fingerprint === 'string' && buttons.fingerprint.length > 0, 'payload 携带页面指纹');

      const bySelector = new Map(buttons.elements.map(e => [cssOf(e.elementId), e]));
      const login = bySelector.get('#loginBtn');
      check(!!login, '按钮 #loginBtn 被采集');
      eq(login?.type, 'button', '按钮类型判定为 button');
      check(String(login?.description).includes('登录'), '按钮描述取自直接文本', login?.description);
      eq(login?.isDownload, false, '普通按钮不是下载按钮');
      eq(bySelector.get('#saveBtn')?.isDownload, true, '「保存」按钮命中下载文本启发式');

      const link = buttons.elements.find(e => e.type === 'link');
      check(!!link, 'pdf 链接被判定为 link 类型');
      eq(link?.isDownload, true, 'pdf 链接命中下载特征');
      check(String(link?.description).includes('[📥下载]'), '下载按钮带 📥 标记', link?.description);
      eq(buttons.elements[0]?.elementId, link?.elementId, '下载链接按评分（+50）置顶');

      // —— regex 过滤：命中置顶 + 未命中排后 ——
      const filtered = serializedScan('buttons', '登录|保存', '');
      eq(filtered.elements.filter(e => e.isHit).length, 2, 'regex 命中 2 个按钮');
      eq(filtered.elements[0]?.isHit, true, '命中元素置顶（第 1）');
      eq(filtered.elements[1]?.isHit, true, '命中元素置顶（第 2）');
      eq(filtered.elements[2]?.isHit, false, '未命中元素排在命中之后');
      eq(filtered.elements[0]?.matchedRegex, true, '命中者 matchedRegex=true');
      eq(filtered.elements[0]?.matchedXpath, null, '未启用 xpath 时 matchedXpath=null');

      // —— 容器级 xpath：命中 toolbar 容器，子按钮经祖先链判定命中 ——
      const toolbar = envA.doc.getElementById('toolbar');
      check(!!toolbar, 'fixture 含 toolbar 容器');
      envA.xpathStub.set('//div[@class="toolbar"]//button', toolbar ? [toolbar] : []);
      const xp = serializedScan('buttons', '', '//div[@class="toolbar"]//button');
      eq(xp.error, undefined, '合法 xpath 无错误');
      eq(
        xp.elements.find(e => cssOf(e.elementId) === '#saveBtn')?.isHit,
        true,
        '容器级 xpath 经祖先链命中子按钮',
      );
      eq(
        xp.elements.find(e => cssOf(e.elementId) === '#saveBtn')?.matchedXpath,
        true,
        '子按钮 matchedXpath=true',
      );
      eq(
        xp.elements.find(e => cssOf(e.elementId) === '#loginBtn')?.matchedXpath,
        false,
        '链外元素 matchedXpath=false',
      );
      eq(cssOf(xp.elements[0]!.elementId), '#saveBtn', 'xpath 命中者置顶');

      // —— 非法过滤条件：带模式化示例的可读错误 ——
      const badXpathButtons = serializedScan('buttons', '', 'INVALID_XPATH');
      check(
        typeof badXpathButtons.error === 'string' &&
          badXpathButtons.error.includes('XPath 1.0') &&
          badXpathButtons.error.includes("//button[contains(.,'提交')]"),
        'buttons 模式非法 xpath 报错含专属示例',
        badXpathButtons.error,
      );
      const badXpathInputs = serializedScan('inputs', '', 'INVALID_XPATH');
      check(
        typeof badXpathInputs.error === 'string' &&
          badXpathInputs.error.includes("//input[@name='keyword']"),
        'inputs 模式非法 xpath 报错含专属示例',
        badXpathInputs.error,
      );
      const badRegex = serializedScan('buttons', '(', '');
      check(
        typeof badRegex.error === 'string' && badRegex.error.includes('regex 参数不是合法'),
        '非法 regex 报错可读',
        badRegex.error,
      );

      // —— inputs 模式：采集范围、placeholder 描述、类型判定 ——
      const inputs = serializedScan('inputs', '', '');
      eq(inputs.error, undefined, 'inputs 模式无错误');
      eq(inputs.elements.length, 3, 'inputs 模式采集 input/select/textarea', inputs.elements.map(e => `${e.type}:${e.elementId}`));
      const textField = inputs.elements.find(e => e.type === 'input_text');
      check(!!textField, '文本框类型判定为 input_text');
      check(
        String(textField?.description).includes('搜索关键词'),
        '文本框描述取自 placeholder',
        textField?.description,
      );
      eq(inputs.elements.some(e => e.type === 'select'), true, '下拉框被采集（type=select）');
      eq(inputs.elements.some(e => e.type === 'textarea'), true, '多行文本被采集（type=textarea）');
      eq(
        inputs.elements.some(e => cssOf(e.elementId) === '#loginBtn'),
        false,
        '按钮不混入输入元素采集',
      );

      const inputFiltered = serializedScan('inputs', '搜索', '');
      eq(inputFiltered.elements.filter(e => e.isHit).length, 1, 'inputs regex 命中 1 个');
      eq(inputFiltered.elements[0]?.elementId, textField?.elementId, '命中的文本框置顶');

      // —— enhance 荷载正常路径：点击 / 填充文本框 / 按 option 文本填充下拉 ——
      const clickOk = await serializedEnhance('click', ref('#loginBtn'));
      eq(clickOk.success, true, '点击未被遮挡的按钮成功', clickOk);

      const fillOk = await serializedEnhance('fill', ref('input[name="keyword"]'), 'hello world');
      eq(fillOk.success, true, '填充文本框成功', fillOk);
      eq(fillOk.finalValue, 'hello world', '填充值回读一致');

      const fillSelect = await serializedEnhance('fill', ref('#sel'), '选项A');
      eq(fillSelect.success, true, '按 option 文本填充下拉框成功', fillSelect);
      eq(fillSelect.finalValue, 'a', '下拉框选中值为 option 的 value');

      const fillMissing = await serializedEnhance('fill', '#does-not-exist', 'x');
      check(
        typeof fillMissing.error === 'string' && fillMissing.error.includes('STALE_ELEMENT'),
        '选择器未命中报错',
        fillMissing.error,
      );
      check(
        typeof fillMissing.error === 'string' && fillMissing.error.includes('FrameId'),
        '未命中提示包含 FrameId 处置指引',
        fillMissing.error,
      );
    } finally {
      envA.restore();
    }

    // —— 遮挡场景：视口内被覆盖的元素在采集与操作两侧都必须被识别 ——
    const envC = installDom(
      `<button id="target" data-rect="10,10,80,30">目标</button>` +
        `<div id="cover" data-rect="10,10,80,30"></div>`,
    );
    try {
      const occluded = serializedScan('buttons', '', '');
      eq(occluded.elements.length, 0, '视口内被遮挡的按钮从采集结果剔除');

      const targetId = (envC.doc as any).__agentNexusReferences.register(envC.doc.getElementById('target'));
      const clickOccluded = await serializedEnhance('click', targetId);
      check(
        clickOccluded.success !== true &&
          typeof clickOccluded.error === 'string' &&
          clickOccluded.error.includes('OBSCURED') &&
          clickOccluded.error.includes('<div#cover>'),
        '点击被遮挡元素返回含遮挡者身份的可读错误',
        clickOccluded.error,
      );
    } finally {
      envC.restore();
    }

    // —— set_files 装载荷载（注入通道）：字节分块暂存 → commit 组装/赋值/回读 → 缓冲清理 ——
    const { setFileInputPayload } = await import('../../tools/browser/set-file-input-payload');
    const serializedSetFiles = (0, eval)(`(${setFileInputPayload.toString()})`) as typeof setFileInputPayload;
    check(typeof serializedSetFiles === 'function', 'set_files 荷载序列化后可求值为函数');
    {
      const envS = installDom(`<input type="file" id="up" data-rect="10,10,150,30">` +
        `<button id="notFile" data-rect="10,50,80,30">不是文件框</button>`);
      const savedDataTransfer = (globalThis as Record<string, unknown>).DataTransfer;
      try {
        // 先跑一次扫描以创建 __agentNexusReferences 注册表
        serializedScan('buttons', '', '');
        // jsdom 未实现 DataTransfer / 不保证 input.files 可写——按协议面打桩：
        // 捕获赋值并回读，FileList 面用数组冒充（payload 只做 Array.from）
        class FakeDataTransfer {
          items: { add: (file: File) => void };
          dropEffect?: string;
          private list: File[] = [];
          constructor() {
            this.items = { add: (file: File) => { this.list.push(file); } };
          }
          get files(): File[] { return this.list; }
        }
        (globalThis as Record<string, unknown>).DataTransfer = FakeDataTransfer;
        const input = envS.doc.getElementById('up') as HTMLInputElement;
        // 可变盒子承接 setter 赋值：局部 let 会被 CFA 收窄成 null，
        // 闭包内的赋值不参与收窄还原，读回时类型退化成 never。
        const captured: { current: File[] | null } = { current: null };
        Object.defineProperty(input, 'files', {
          configurable: true,
          get: () => captured.current,
          set: (value: File[]) => { captured.current = value; },
        });
        const fired: string[] = [];
        for (const type of ['input', 'change']) input.addEventListener(type, () => fired.push(type));
        const registryS = (envS.doc as any).__agentNexusReferences;
        const id = registryS.register(input);
        const payloadBytes = new TextEncoder().encode('resume-bytes');
        const b64 = Buffer.from(payloadBytes).toString('base64');
        const spec = [{ name: 'resume.pdf', size: payloadBytes.length, mime: 'application/pdf' }];

        // 1) 完整链路：append → commit → 回读一致 + 缓冲清理
        let r: any = serializedSetFiles('append', 'tok-0001', 0, b64, id, []);
        eq(r.success, true, 'append 暂存字节成功', r);
        eq(r.bytes, payloadBytes.length, 'append 回报已解码的字节数', r);
        r = serializedSetFiles('commit', 'tok-0001', 0, '', id, spec);
        eq(r.success, true, 'commit 装载成功并回读一致', r);
        eq(r.outcome, 'files_set', 'outcome 标记 files_set');
        eq(r.readback, 'matched', '回读一致时 readback=matched');
        eq(captured.current?.length, 1, 'input.files 收到 1 个文件');
        eq(captured.current?.[0]?.name, 'resume.pdf', '文件名透传');
        eq(captured.current?.[0]?.size, payloadBytes.length, '文件字节数一致');
        eq(captured.current?.[0]?.type, 'application/pdf', 'MIME 透传');
        eq(JSON.stringify(fired), JSON.stringify(['input', 'change']), 'input/change 各派发一次');
        const buffers = (envS.doc.defaultView as any).__anxUploadBuffers;
        check(!buffers || !Object.keys(buffers).length, 'commit 后页面侧缓冲已清理');

        // 2) 目标与状态防御（暂存标识 8-64 位合法 token；载荷自身的每个错误
        //    分支都发生在触碰目标之前：input.files 与事件计数保持不变）
        const eventsBefore = fired.length;
        const filesBefore = captured.current;
        r = serializedSetFiles('commit', 'tok-0002', 0, '', 'anx:0:deadbeef:1', [{ name: 'a', size: 1, mime: '' }]);
        check(String(r.error).includes('STALE_ELEMENT'), '失效引用报 STALE_ELEMENT', r.error);
        const btnId = (envS.doc as any).__agentNexusReferences.register(envS.doc.getElementById('notFile'));
        r = serializedSetFiles('commit', 'tok-0003', 0, '', btnId, [{ name: 'a', size: 1, mime: '' }]);
        check(String(r.error).includes('INVALID_TARGET'), '非 file 目标报 INVALID_TARGET', r.error);
        r = serializedSetFiles('commit', 'tok-0004', 0, '', id, []);
        check(String(r.error).includes('INVALID_ARGUMENT'), '空 specs 报 INVALID_ARGUMENT', r.error);
        r = serializedSetFiles('commit', 'bad', 0, '', id, [{ name: 'a', size: 1, mime: '' }]);
        check(String(r.error).includes('INVALID_ARGUMENT'), '非法暂存标识被拒绝', r.error);
        r = serializedSetFiles('commit', 'tok-0005', 0, '', id, [{ name: 'big.bin', size: 4, mime: '' }]);
        check(String(r.error).includes('TRANSFER_INTERRUPTED'), '缓冲缺失报 TRANSFER_INTERRUPTED', r.error);
        r = serializedSetFiles('append', 'tok-0006', 0, '***not-base64***', id, []);
        check(String(r.error).includes('TRANSFER_CORRUPT'), '非法 base64 块在暂存阶段即报 TRANSFER_CORRUPT', r.error);
        r = serializedSetFiles('append', 'tok-0007', 0, b64, id, []);
        r = serializedSetFiles('commit', 'tok-0007', 0, '', id, [{ name: 'short.pdf', size: 3, mime: '' }]);
        check(String(r.error).includes('TRANSFER_CORRUPT') && String(r.error).includes('字节数不符'),
          '字节数不符（缺块/坏块）在触碰 input 之前失败', r.error);
        // 多选防御：目标未开 multiple 却传多文件（校验先于缓冲读取）
        r = serializedSetFiles('commit', 'tok-0008', 0, b64, id, [
          { name: 'a', size: payloadBytes.length, mime: '' },
          { name: 'b', size: payloadBytes.length, mime: '' },
        ]);
        check(String(r.error).includes('INVALID_TARGET') && String(r.error).includes('多选'), 'multiple=false 拒绝多文件', r.error);
        eq(fired.length, eventsBefore, '以上失败分支都不派发事件');
        eq(captured.current, filesBefore, '以上失败分支都不触碰 input.files');

        // 赋值未生效：一个事件都不派发（绝不带着空 files 触发页面上传流程）
        Object.defineProperty(input, 'files', {
          configurable: true,
          get: () => captured.current,
          set: () => { captured.current = []; },
        });
        serializedSetFiles('append', 'tok-0009', 0, b64, id, []);
        r = serializedSetFiles('commit', 'tok-0009', 0, '', id, spec);
        check(String(r.error).includes('ASSIGN_REJECTED'), '赋值后 input.files 不符报 ASSIGN_REJECTED', r.error);
        eq(fired.length, eventsBefore, '赋值未生效时不派发 input/change');
        Object.defineProperty(input, 'files', {
          configurable: true,
          get: () => captured.current,
          set: (value: File[]) => { captured.current = value; },
        });

        // 页面在 change 处理器里读取后清空 input（react-dropzone 等的常见行为）：
        // 属「页面已消费」，如实转述为 cleared_by_page，不报错
        const clearOnchange = () => { captured.current = []; };
        input.addEventListener('change', clearOnchange);
        serializedSetFiles('append', 'tok-0010', 0, b64, id, []);
        r = serializedSetFiles('commit', 'tok-0010', 0, '', id, spec);
        input.removeEventListener('change', clearOnchange);
        eq(r.success, true, '页面读取后清空 input 仍算装载成功', r);
        eq(r.readback, 'cleared_by_page', '回读如实转述为 cleared_by_page');
        eq(r.files?.[0]?.name, 'resume.pdf', '装载时刻的文件清单原样返回');
        // cleanup 幂等
        r = serializedSetFiles('append', 'tok-0011', 0, b64, id, []);
        r = serializedSetFiles('cleanup', 'tok-0011', 0, '', '', []);
        eq(r.success, true, 'cleanup 清理暂存缓冲');
        check(!(envS.doc.defaultView as any).__anxUploadBuffers, 'cleanup 后暂存根对象一并移除');

        // 3) drop 序列：纯拖拽区装载（不触 input.files，事件携带 files）
        const savedDragEvent = (globalThis as Record<string, unknown>).DragEvent;
        const dragLog: string[] = [];
        class FakeDragEvent extends Event {
          dataTransfer: unknown;
          constructor(type: string, init?: EventInit & { dataTransfer?: unknown }) {
            super(type, init);
            this.dataTransfer = init?.dataTransfer;
          }
        }
        (globalThis as Record<string, unknown>).DragEvent = FakeDragEvent;
        const dropTarget = envS.doc.getElementById('notFile')!;
        for (const type of ['dragenter', 'dragover', 'drop', 'dragleave'])
          dropTarget.addEventListener(type, () => dragLog.push(type));
        const dropId = (envS.doc as any).__agentNexusReferences.register(dropTarget);
        r = serializedSetFiles('append', 'tok-drop1', 0, b64, dropId, []);
        eq(r.success, true, 'drop 前 append 暂存字节成功', r);
        r = serializedSetFiles('drop', 'tok-drop1', 0, '', dropId, [
          { name: '投递说明.txt', size: payloadBytes.length, mime: 'text/plain' },
        ]);
        const dropOutcome = r;
        const dropLogSnapshot = [...dragLog];
        const buffersAfterDrop = (envS.doc.defaultView as any).__anxUploadBuffers;
        if (savedDragEvent === undefined) delete (globalThis as Record<string, unknown>).DragEvent;
        else (globalThis as Record<string, unknown>).DragEvent = savedDragEvent;
        eq(dropOutcome.success, true, 'drop 装载成功', dropOutcome);
        eq(dropOutcome.outcome, 'files_dropped', 'drop 的 outcome 标记 files_dropped');
        eq(dropOutcome.files?.[0]?.name, '投递说明.txt', 'drop 返回携带的文件清单');
        eq(
          JSON.stringify(dropLogSnapshot),
          // 与浏览器真实拖放同序：进入 → 悬停 → 释放。真实拖放在 drop 之后不会
          // 再给目标派发 dragleave（只在离开元素或取消拖拽时出现）。
          JSON.stringify(['dragenter', 'dragover', 'drop']),
          '按真实拖放顺序派发事件',
        );
        check(!fired.length || fired.length === eventsBefore + 2, 'drop 不触碰任何 file input');
        check(
          !buffersAfterDrop || !Object.keys(buffersAfterDrop).length,
          'drop 后页面侧缓冲已清理',
        );
      } finally {
        if (savedDataTransfer === undefined) delete (globalThis as Record<string, unknown>).DataTransfer;
        else (globalThis as Record<string, unknown>).DataTransfer = savedDataTransfer;
        envS.restore();
      }
    }

    // —— form 视图扫描：字段盘点（含只读/隐藏 file）、分区脚手架、文档序 ——
    const envF = installDom(
      `<h2 id="sec1">基本信息</h2>` +
        `<input id="name" data-rect="10,10,150,30" placeholder="姓名">` +
        `<input id="ro" data-rect="10,50,150,30" placeholder="起始日期" readonly>` +
        `<input id="up" type="file" style="display:none" data-rect="10,90,150,30">` +
        `<h2 id="sec2">教育情况</h2>` +
        `<input id="school" data-rect="10,130,150,30" name="school">`,
    );
    try {
      const form = serializedScan('form', '', '').elements;
      const domId = (elId: string): string =>
        (((envF.doc as any).__agentNexusReferences.resolve(elId) as Element | null)?.id as string) ?? '';
      const rows = form.map(row => ({ ...row, domId: domId(row.elementId) }));
      check(rows.some(r => r.domId === 'name') && rows.some(r => r.domId === 'school'), 'form 采集普通字段', JSON.stringify(rows.map(r => r.domId)));
      check(rows.some(r => r.domId === 'ro'), 'form 保留 readonly 字段（盘点不做过滤）');
      check(rows.some(r => r.domId === 'up'), 'form 保留隐藏的 file input');
      const sections = rows.filter(r => r.type === 'section');
      eq(sections.length, 2, 'form 采集两条分区标题脚手架');
      check(sections.some(r => r.domId === 'sec1') && sections.some(r => r.domId === 'sec2'), '分区脚手架绑定标题元素');
      check(rows.every(r => typeof r.y === 'number'), 'form 每条记录携带文档坐标 y');
      const fieldOrder = rows.filter(r => r.type !== 'section').map(r => r.domId);
      eq(JSON.stringify(fieldOrder), JSON.stringify(['name', 'ro', 'up', 'school']), 'form 字段按文档 y 升序');
      const hidden = rows.find(r => r.domId === 'up');
      eq(hidden?.type, 'input_file', 'file input 类型标记为 input_file');
    } finally {
      envF.restore();
    }

    // —— uploads 模式（browser_upload scan）：一键盘点上传面，宽进严出 ——
    const envU = installDom(
      `<input type="file" id="hiddenUp" style="display:none" data-rect="10,10,150,30">` +
        `<div class="ant-upload-drag-container" data-rect="10,60,300,120">` +
        `<input type="file" id="antdUp" style="display:none" data-rect="20,70,100,20">` +
        `<span>点击或将文件拖拽到这里上传</span></div>` +
        `<div class="atsx-upload-drag-container" data-rect="10,200,300,120">` +
        `<button id="pickBtn" data-rect="20,220,80,30">选择文件</button></div>` +
        `<div class="dropzone" data-rect="10,340,300,100" ondrop="" ondragover="">` +
        `<span>拖放文件到这里</span></div>` +
        `<button id="saveBtn" data-rect="10,460,80,30">保存草稿</button>` +
        // 表单提交按钮：即使文案带「导入文件」也不是上传入口（诱导点击会提交整张表单）
        `<form><button type="submit" id="importSubmit" data-rect="200,460,80,30">导入文件</button></form>` +
        // 泛词噪声：dropdown / Select / profile 都不是上传语义
        `<button id="dropdownBtn" class="dropdown-toggle" data-rect="10,500,80,30">Select option</button>` +
        `<a id="profileLink" class="file-menu" href="/profile" data-rect="10,540,80,30">Profile</a>` +
        // 「选择文件」按钮与隐藏 input 同住一个紧凑上传卡片 → 一行（input 行）
        `<div class="upload-card" data-rect="10,580,200,60">` +
        `<button id="cardPick" data-rect="20,590,80,30">选择文件</button><span>或拖放</span>` +
        `<input type="file" id="cardUp" style="display:none" data-rect="30,600,20,20"></div>` +
        // Web Component 包壳：input 与按钮都在影子树里 → 一行（input 行）
        `<div id="wcUpload"></div>`,
    );
    try {
      const wcHost = envU.doc.getElementById('wcUpload')!;
      wcHost.attachShadow({ mode: 'open' }).innerHTML =
        '<input type="file" id="wcUp" style="display:none"><button id="wcPick">选择文件</button>';
      const uploads = serializedScan('uploads', '', '').elements;
      const resolveU = (elId: string): Element | null =>
        ((envU.doc as any).__agentNexusReferences.resolve(elId) as Element | null);
      const rowFor = (el: Element | null) =>
        el ? uploads.find(r => resolveU(r.elementId) === el) : undefined;
      const $ = (sel: string) => envU.doc.querySelector(sel);
      eq(rowFor($('#hiddenUp'))?.type, 'input_file', '隐藏 file input 盘点为 input_file');
      eq(rowFor($('#antdUp'))?.type, 'input_file', 'antd 包壳内嵌 input 盘点为 input_file');
      eq(
        rowFor($('.ant-upload-drag-container')),
        undefined,
        'antd 容器壳不重复出行（关联 input 已收录 → 一处上传面一行）',
      );
      eq(
        rowFor($('#antdUp'))?.description,
        '点击或将文件拖拽到这里上传',
        '隐藏 input 的描述回填为用户实际看到的代理面文案',
      );
      eq(
        rowFor($('.atsx-upload-drag-container'))?.type,
        'upload_dropzone',
        '带内嵌按钮的拖放容器由容器代表（upload_dropzone；set_files 会自动定位并点击内嵌按钮）',
      );
      eq(
        rowFor($('#pickBtn')),
        undefined,
        '容器内嵌按钮不与容器重复出行',
      );
      eq(
        rowFor($('.dropzone'))?.type,
        'upload_dropzone',
        '原生拖拽回调的纯拖拽区盘点为 upload_dropzone',
      );
      eq(
        rowFor($('#saveBtn')),
        undefined,
        '无上传语义的普通按钮被分类闸门剔除（噪声不出行）',
      );
      eq(rowFor($('#importSubmit')), undefined, '表单提交按钮不出行（对它诱导点击会提交整张表单）');
      eq(rowFor($('#dropdownBtn')), undefined, '泛词噪声不出行：dropdown / Select option 不是上传语义');
      eq(rowFor($('#profileLink')), undefined, '泛词噪声不出行：file-menu / Profile 不是上传语义');
      eq(
        rowFor($('#cardUp'))?.type,
        'input_file',
        '与「选择文件」按钮同住一个上传卡片的隐藏 input 出行',
      );
      eq(
        rowFor($('#cardPick')),
        undefined,
        '紧凑上传卡片内的按钮是 input 的代理面，不单独出行',
      );
      eq(
        rowFor($('.upload-card')),
        undefined,
        '紧凑上传卡片容器本身不重复出行',
      );
      const inShadow = uploads.filter(
        r => ((resolveU(r.elementId)?.getRootNode() as any)?.host === wcHost),
      );
      eq(inShadow.length, 1, '同一个影子树上传组件只出一行（内嵌按钮被剪重）', inShadow.map(r => r.type));
      eq(
        inShadow[0] && resolveU(inShadow[0].elementId)?.id,
        'wcUp',
        'Web Component 影子树里的 file input 被盘点为 input_file',
      );
      eq(uploads.length, 6, '每处上传面恰好一行（隐藏 input / antd input / atsx 拖放容器 / 拖拽区 / 卡片 input / 影子树 input）',
        uploads.map(r => r.type));
      eq(uploads.filter(r => r.type === 'input_file').length, 4, '四处真实 file input 各自出行');
      check(
        uploads.slice(0, 4).every(r => r.type === 'input_file') &&
          uploads.slice(4).every(r => r.type === 'upload_dropzone'),
        '排序：真实 file input 恒定置顶，无 input 的拖放面排在其后',
        uploads.map(r => r.type),
      );
      eq(
        (rowFor($('#hiddenUp'))?.details as any)?.hasInput,
        true,
        'input 行 details.hasInput=true',
      );
      eq(
        (rowFor($('#hiddenUp'))?.details as any)?.visible,
        false,
        '隐藏 input 的 details.visible=false（未渲染）',
      );
      eq(
        (rowFor($('.dropzone'))?.details as any)?.hasInput,
        false,
        '拖拽区行 details.hasInput=false（交互层走拖放装载）',
      );
    } finally {
      envU.restore();
    }

    // —— uploads 模式：禁用状态如实出行并标记（盘点不做操作层过滤）——
    const envUD = installDom(
      `<fieldset disabled><input type="file" id="fsUp" data-rect="10,10,100,20"></fieldset>` +
        `<input type="file" id="okUp" data-rect="10,60,100,20" aria-label="上传头像">`,
    );
    try {
      const rows = serializedScan('uploads', '', '').elements;
      const byDom = (id: string) =>
        rows.find(r => ((envUD.doc as any).__agentNexusReferences.resolve(r.elementId) as Element)?.id === id);
      eq(byDom('fsUp')?.type, 'input_file', '被 fieldset 禁用的上传控件仍然出行（页面存在上传能力的事实）');
      eq((byDom('fsUp')?.details as any)?.disabled, true, '禁用状态写入 details.disabled');
      eq((byDom('okUp')?.details as any)?.disabled, false, '可用控件的 details.disabled=false');
      eq(byDom('okUp')?.description, '上传头像', '可见 input 的描述取 aria-label');
    } finally {
      envUD.restore();
    }

    // —— parent* 父容器作用域：裁剪语义、xpath 越界回归、containerMiss、shadow ——
    const envP = installDom(
      `<div id="outer" data-rect="10,10,300,400">` +
        `<div id="inner" data-rect="20,20,260,300">` +
        `<input id="inInner" name="scopedField" data-rect="30,60,120,30">` +
        `</div>` +
        `<input id="inOuterOnly" data-rect="30,360,120,30">` +
        `</div>` +
        `<input id="outside" data-rect="400,60,120,30">`,
    );
    try {
      const runScope = (selector = '', xp = '', mode = 'inputs', parentXPath = '') =>
        serializedScan(mode as any, '', xp, 0, selector, parentXPath);
      const domIdOf = (elId: string): string =>
        (((envP.doc as any).__agentNexusReferences?.resolve(elId) as Element | null)?.id as string) ?? '';
      const idsOf = (payload: any): string[] =>
        (Array.isArray(payload?.elements) ? payload.elements : []).map((el: any) => domIdOf(el.elementId));
      // jsdom 的 document.evaluate 被 installDom 换成登记式 stub——
      // 本组用到的 XPath 必须先登记（未登记表达式一律抛错，见 installDom 注释）
      envP.xpathStub.set('//input[@id="outside"]', [envP.doc.getElementById('outside')!]);
      envP.xpathStub.set('//input[@id="inInner"]', [envP.doc.getElementById('inInner')!]);
      envP.xpathStub.set('//div[@id="inner"]', [envP.doc.getElementById('inner')!]);

      // 1) 结果集裁剪：容器内保留，容器外与其它分支排除
      let ids = idsOf(runScope('#inner'));
      check(
        ids.includes('inInner') && !ids.includes('inOuterOnly') && !ids.includes('outside'),
        'parentSelector 裁剪结果集（容器外元素不返回）',
        JSON.stringify(ids),
      );

      // 2) xpath 越界回归：parent* + xpath 组合下，xpath 也不能把容器外元素带进来
      ids = idsOf(runScope('#inner', '//input[@id="outside"]'));
      check(!ids.includes('outside'), 'parentSelector + xpath 组合不再漏出容器外元素', JSON.stringify(ids));
      const innerHit = runScope('#inner', '//input[@id="inInner"]');
      ids = idsOf(innerHit);
      check(ids.includes('inInner'), '容器内 xpath 命中仍进结果', JSON.stringify(ids));
      const hitRow = (innerHit.elements as any[]).find(el => domIdOf(el.elementId) === 'inInner');
      eq(hitRow?.matchedXpath, true, '容器内 xpath 命中标记保留');

      // 3) 容器自身不进结果（即使它本身是可采集节点）
      ids = idsOf(runScope('#inner', '//div[@id="inner"]'));
      check(!ids.includes('inner'), '容器自身不进结果集', JSON.stringify(ids));

      // 4) 零命中 → containerMiss（帧级信号，非错误）；非法 CSS → 显式错误
      const miss = runScope('#__anx_no_such_container__');
      eq(miss.containerMiss, true, '零命中返回 containerMiss 标记');
      eq((miss.elements ?? []).length, 0, 'containerMiss 不带元素');
      check(!miss.error, 'containerMiss 不是 error（由宿主决定升级时机）');
      const badCss = runScope('div[');
      check(
        typeof badCss.error === 'string' && badCss.error.includes('CSS'),
        '非法 CSS 选择器报可读错误',
        badCss.error,
      );

      // 5) parentXPath 作用域 + 非法 XPath
      const byXPath = runScope('', '', 'inputs', '//div[@id="inner"]');
      ids = idsOf(byXPath);
      check(ids.includes('inInner') && !ids.includes('outside'), 'parentXPath 同样裁剪结果集', JSON.stringify(ids));
      const badXp = runScope('', '//[');
      check(
        typeof badXp.error === 'string' && badXp.error.includes('XPath'),
        '非法父 XPath 报可读错误',
        badXp.error,
      );

      // 6) 嵌套容器去重：命中 outer+inner 只按最外层遍历一次
      ids = idsOf(runScope('#outer, #inner'));
      eq(ids.filter(id => id === 'inInner').length, 1, '嵌套容器不重复采集');
      check(!ids.includes('outside'), '嵌套裁剪不外溢');

      // 7) 容器 shadow 树内的元素算在作用域内（contains 不跨 shadow，需 host 提升）
      const shHost = envP.doc.createElement('div');
      shHost.id = 'shHost';
      shHost.setAttribute('data-rect', '500,60,120,60');
      envP.doc.body.appendChild(shHost);
      const shadowRoot = shHost.attachShadow({ mode: 'open' });
      shadowRoot.innerHTML = '<input id="shIn" data-rect="510,70,100,30">';
      ids = idsOf(runScope('#shHost'));
      check(ids.includes('shIn'), '容器 shadow 内元素算在作用域内', JSON.stringify(ids));
    } finally {
      envP.restore();
    }
  } finally {
    restoreGlobals(); // 双保险：无论断言是否抛错，页面全局对象必须清理干净
  }
}

// ==================== 9. browser_page_exec 数据通道（自动暂存 / 2000 字符预览 / readRef 分页） ====================

{
  const { PageExecTool } = await import('../../tools/browser/page-exec-tool');
  const execTool = new PageExecTool();

  /** 直接构造注入返回（chrome.scripting 桩按 payloadResults 原样返回） */
  const setExecResult = (result: Record<string, unknown>): void => {
    resetTabStub();
    tabStub.payloadResults = [{ frameId: 0, result: { success: true, ...result } }];
  };

  await dataRefStore.remove('all');

  // —— 小结果：默认（省略 saveResult）也暂存，result 为全量 JSON 文本 ——
  setExecResult({ value: { ok: true, n: 1 }, rawJson: '{"ok":true,"n":1}' });
  const small = await execTool.execute({ code: 'return {ok:true,n:1}' });
  check(small.success, '小结果执行成功', small.error);
  const smallData = dataOf(small);
  check(!!smallData.dataRef, '默认（省略 saveResult）小结果也暂存');
  eq(smallData.dataRefTrigger, 'default', '省略参数触发标记为 default');
  eq(smallData.result, '{"ok":true,"n":1}', '小结果全量 JSON 封装进 result');
  eq(smallData.resultTruncated, undefined, '小结果无截断标记');

  // —— 小结果 + 显式 saveResult=false：跳过暂存，结构化值直接返回 ——
  setExecResult({ value: { ok: true, n: 2 }, rawJson: '{"ok":true,"n":2}' });
  const smallNoSave = await execTool.execute({ code: 'return {ok:true,n:2}', saveResult: false });
  check(smallNoSave.success, '显式 false 执行成功', smallNoSave.error);
  const smallNoSaveData = dataOf(smallNoSave);
  eq(smallNoSaveData.dataRef, undefined, 'saveResult=false 且 ≤2000 字符时不暂存');
  eq(smallNoSaveData.result, { ok: true, n: 2 }, '未暂存小结果全量结构化返回');

  // —— 超长结果：默认暂存 + 前 2000 字符预览 ——
  const bigRows = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, name: `商品-${i + 1}`, price: 9.9 + i }));
  const bigJson = JSON.stringify(bigRows);
  check(bigJson.length > 3000, '样本数据显著超过自动暂存阈值', bigJson.length);
  setExecResult({ value: bigRows, rawJson: bigJson });
  const auto = await execTool.execute({ code: 'return rows', label: '第1页' });
  check(auto.success, '超长结果执行成功', auto.error);
  const autoData = dataOf(auto);
  check(!!autoData.dataRef, '超 2000 字符默认暂存');
  eq(autoData.dataRefTrigger, 'default', '省略参数触发标记为 default');
  eq(autoData.resultType, 'json-preview', '暂存模式 resultType 为 json-preview');
  eq(autoData.result, bigJson.slice(0, 2000), 'result 为全量 JSON 前 2000 字符');
  eq((autoData.result as string).length, 2000, '预览恰好 2000 字符');
  eq(autoData.resultTruncated, true, '超长结果带 truncated 标记');
  eq(autoData.totalChars, bigJson.length, 'totalChars 为全量长度');
  eq(autoData.dataRef.label, '第1页', 'label 透传到自动暂存批次');
  eq(autoData.dataRef.rowCount, 150, 'dataRef 行数统计正确');
  check(String(autoData.dataRefGuide).includes('readRef'), '引导文案包含分页读取指引');
  check(String(autoData.dataRefGuide).includes('xlsx_tool'), '引导文案包含导出指引');
  check(String(autoData.dataRefGuide).includes('12 小时'), '引导文案标注有效期');
  check(
    JSON.stringify(autoData).length < 6000,
    '自动暂存响应总载荷有界（不含全量数据）',
    JSON.stringify(autoData).length,
  );
  const refId = String(autoData.dataRef.id);
  const storedEntry = await dataRefStore.get(refId);
  eq(storedEntry?.json, bigJson, '暂存区保存的是全量 JSON');

  // —— 超长结果 + 显式 saveResult=false：仍强制暂存（防截断丢失），trigger=auto ——
  setExecResult({ value: bigRows, rawJson: bigJson });
  const forcedAuto = await execTool.execute({ code: 'return rows', saveResult: false, label: '强制暂存' });
  check(forcedAuto.success, '显式 false 超长结果执行成功', forcedAuto.error);
  const forcedAutoData = dataOf(forcedAuto);
  check(!!forcedAutoData.dataRef, 'saveResult=false 超长结果仍自动暂存');
  eq(forcedAutoData.dataRefTrigger, 'auto', '显式 false 的强制暂存标记为 auto');

  // —— 显式 saveResult=true：小结果也暂存，trigger=explicit ——
  setExecResult({ value: { a: 1 }, rawJson: '{"a":1}' });
  const forced = await execTool.execute({ code: 'return {a:1}', saveResult: true });
  check(forced.success, '显式暂存执行成功', forced.error);
  const forcedData = dataOf(forced);
  check(!!forcedData.dataRef, 'saveResult=true 小结果也暂存');
  eq(forcedData.dataRefTrigger, 'explicit', '显式触发标记为 explicit');
  eq(forcedData.result, '{"a":1}', '小数据全部封装进 result');
  eq(forcedData.resultTruncated, undefined, '小数据无截断标记');

  // —— 返回值疑似错误对象：warnings 浮出提示，但原始结果不被改动 ——
  setExecResult({
    value: { message: 'API rate limit exceeded for 1.2.3.4.', documentation_url: 'https://docs.github.com/rest' },
    rawJson: '{"message":"API rate limit exceeded for 1.2.3.4.","documentation_url":"https://docs.github.com/rest"}',
  });
  const errShape = await execTool.execute({ code: 'return r', saveResult: false });
  check(errShape.success, '疑似错误对象：执行仍成功（只是提示）', errShape.error);
  const errShapeData = dataOf(errShape);
  check(
    Array.isArray(errShapeData.warnings) && String(errShapeData.warnings[0]).includes('疑似错误响应'),
    '疑似错误对象：warnings 携带浮出提示',
    errShapeData.warnings,
  );
  check(
    String(errShapeData.warnings?.[0]).includes('res.ok'),
    '疑似错误对象：提示指出 fetch 未检查 res.ok',
  );
  eq(
    (errShapeData.result as Record<string, unknown>).message,
    'API rate limit exceeded for 1.2.3.4.',
    '疑似错误对象：原始结果字段不被改动',
  );

  // 单字段错误对象（GitHub 限流最小形态）与中文关键词同样命中
  setExecResult({ value: { message: '请求被限流，请稍后再试' }, rawJson: '{"message":"请求被限流，请稍后再试"}' });
  const cnShape = await execTool.execute({ code: 'return e', saveResult: false });
  check(
    Array.isArray(dataOf(cnShape).warnings) && String(dataOf(cnShape).warnings[0]).includes('疑似错误响应'),
    '中文限流错误对象：同样浮出提示',
  );

  // 正常业务数据（含 message 字段但结构丰富、无错误信号）不得误报
  setExecResult({
    value: { message: '加载成功', items: [{ id: 1 }, { id: 2 }], total: 2 },
    rawJson: '{"message":"加载成功","items":[{"id":1},{"id":2}],"total":2}',
  });
  const normalShape = await execTool.execute({ code: 'return d', saveResult: false });
  eq(dataOf(normalShape).warnings, undefined, '正常业务数据（无错误信号）不误报');

  // 键数超过 4 的对象即便含 message 也不判错误形态（保守上限）
  const wideShape = { message: 'ok', a: 1, b: 2, c: 3, d: 4 };
  setExecResult({ value: wideShape, rawJson: JSON.stringify(wideShape) });
  const wideResult = await execTool.execute({ code: 'return w', saveResult: false });
  eq(dataOf(wideResult).warnings, undefined, '键数超限的宽对象不判错误形态');

  // —— 阈值边界（显式 false）：恰好 2000 不暂存、2001 强制暂存 ——
  const atJson = JSON.stringify('x'.repeat(1998)); // 1998 + 2 个引号 = 2000 字符
  eq(atJson.length, 2000, '边界样本恰好 2000 字符');
  setExecResult({ value: 'x'.repeat(1998), rawJson: atJson });
  const atLimit = await execTool.execute({ code: 'x', saveResult: false });
  eq(dataOf(atLimit).dataRef, undefined, 'saveResult=false 且恰好 2000 字符不暂存');
  const overJson = JSON.stringify('x'.repeat(1999)); // 2001 字符
  eq(overJson.length, 2001, '边界样本 2001 字符');
  setExecResult({ value: 'x'.repeat(1999), rawJson: overJson });
  const overLimit = await execTool.execute({ code: 'x', saveResult: false });
  check(!!dataOf(overLimit).dataRef, 'saveResult=false 时 2001 字符仍触发自动暂存');

  // —— 非法 saveResult 类型被拒绝 ——
  setExecResult({ value: { a: 1 }, rawJson: '{"a":1}' });
  const badSave = await execTool.execute({ code: 'return {a:1}', saveResult: 'yes' as unknown as boolean });
  check(!badSave.success && String(badSave.error).includes('saveResult'), '非布尔 saveResult 被拒绝', badSave.error);

  // —— readRef 分页读取：首页 / 续读 / 尾页 / 越界收敛 / limit 收敛 ——
  resetTabStub();
  const page1 = await execTool.execute({ readRef: refId });
  check(page1.success, 'readRef 首页读取成功', page1.error);
  const page1Data = dataOf(page1);
  eq(page1Data.offset, 0, '默认从 0 开始');
  eq(page1Data.limit, 2000, '默认页大小 2000');
  eq(page1Data.content, bigJson.slice(0, 2000), '首页内容为前 2000 字符');
  eq(page1Data.totalChars, bigJson.length, '读取响应携带 totalChars');
  eq(page1Data.hasMore, true, '首页还有后续');
  eq(page1Data.nextOffset, 2000, 'nextOffset 指向下一页起点');

  const page2 = await execTool.execute({ readRef: refId, offset: page1Data.nextOffset as number, limit: 500 });
  check(page2.success, '第二页读取成功', page2.error);
  const page2Data = dataOf(page2);
  eq(page2Data.content, bigJson.slice(2000, 2500), '第二页内容正确');
  eq(page2Data.nextOffset, 2500, 'nextOffset 随分页推进');

  const tailOffset = bigJson.length - 10;
  const tail = await execTool.execute({ readRef: refId, offset: tailOffset });
  check(tail.success, '尾页读取成功', tail.error);
  const tailData = dataOf(tail);
  eq(tailData.content, bigJson.slice(tailOffset), '尾页返回剩余 10 字符');
  eq(tailData.hasMore, false, '末页 hasMore=false');

  const past = await execTool.execute({ readRef: refId, offset: bigJson.length + 500 });
  check(past.success, '越界 offset 不报错', past.error);
  const pastData = dataOf(past);
  eq(pastData.content, '', '越界返回空页');
  eq(pastData.hasMore, false, '越界 hasMore=false');
  check(String(pastData.note).includes('末尾'), '越界给出收敛说明', pastData.note);

  const wide = await execTool.execute({ readRef: refId, limit: 5000 });
  check(wide.success, '超限 limit 不报错', wide.error);
  const wideData = dataOf(wide);
  eq((wideData.content as string).length, 2000, 'limit 超上限收敛到 2000');
  check(String(wideData.note).includes('上限'), 'limit 收敛给出说明', wideData.note);

  // —— 分页读取不依赖标签页（无激活标签也能读暂存数据）——
  tabStub.tabs = [];
  const noTab = await execTool.execute({ readRef: refId });
  check(noTab.success, 'readRef 模式不依赖标签页', noTab.error);
  resetTabStub();

  // —— 读取参数防御 ——
  const badOffset = await execTool.execute({ readRef: refId, offset: -1 });
  check(!badOffset.success && String(badOffset.error).includes('offset'), '负 offset 被拒绝', badOffset.error);
  const badOffsetType = await execTool.execute({ readRef: refId, offset: 'abc' as unknown as number });
  check(!badOffsetType.success && String(badOffsetType.error).includes('offset'), '非数字 offset 被拒绝', badOffsetType.error);
  const badLimit = await execTool.execute({ readRef: refId, limit: 0 });
  check(!badLimit.success && String(badLimit.error).includes('limit'), 'limit=0 被拒绝', badLimit.error);
  const badRefType = await execTool.execute({ readRef: 123 as unknown as string });
  check(!badRefType.success && String(badRefType.error).includes('readRef'), '非字符串 readRef 被拒绝', badRefType.error);
  const missingRef = await execTool.execute({ readRef: 'zzzzzzzz' });
  check(!missingRef.success && String(missingRef.error).includes('不存在或已过期'), '失效引用报错可读', missingRef.error);

  // —— 模式互斥与缺参防御 ——
  const conflict = await execTool.execute({ code: '1+1', readRef: refId });
  check(!conflict.success && String(conflict.error).includes('互斥'), 'code 与 readRef 互斥', conflict.error);
  // 执行模式下携带 offset/limit（面板默认值回填场景）：宽容忽略、不阻断执行
  setExecResult({ value: 7, rawJson: '7' });
  const strayOffset = await execTool.execute({ code: '1+1', offset: 0, limit: 2000 });
  check(strayOffset.success, '执行模式下 offset/limit 被忽略而非报错', strayOffset.error);
  eq(dataOf(strayOffset).result, '7', '忽略 stray 参数后正常返回执行结果（默认暂存 → JSON 文本）');
  check(!!dataOf(strayOffset).dataRef, '默认暂存对 stray 参数场景同样生效');
  const noCode = await execTool.execute({});
  check(!noCode.success && String(noCode.error).includes('code'), '缺少 code 时给出可读错误', noCode.error);
  check(String(noCode.error).includes('readRef'), '缺参错误同时引导 readRef 模式', noCode.error);

  // —— 捕获失败（超上限）：输出降级为有界前缀并告警，不阻断执行结果 ——
  const bigValue = Array.from({ length: 80 }, (_, i) => ({ id: i, text: 'x'.repeat(60) }));
  setExecResult({
    value: bigValue,
    rawJsonError: '数据量 9999999 字符超过单次暂存上限 6000000——请在脚本内先筛选字段或限制条数后分批保存',
  });
  const overflow = await execTool.execute({ code: 'return hugeData', saveResult: false });
  check(overflow.success, '捕获失败不阻断执行结果', overflow.error);
  const overflowData = dataOf(overflow);
  eq(overflowData.dataRef, undefined, '捕获失败不产生 dataRef');
  check(
    typeof overflowData.result === 'string' && (overflowData.result as string).length <= 2000,
    '超限输出降级为 ≤2000 字符前缀',
    typeof overflowData.result === 'string' ? (overflowData.result as string).length : typeof overflowData.result,
  );
  eq(overflowData.resultTruncated, true, '降级输出带截断标记');
  check(
    Array.isArray(overflowData.warnings) && String((overflowData.warnings as string[])[0]).includes('自动暂存'),
    '给出无法自动暂存告警',
    overflowData.warnings,
  );

  // —— 默认暂存模式下同样的捕获失败：告警措辞为「数据暂存失败」——
  setExecResult({
    value: bigValue,
    rawJsonError: '数据量 9999999 字符超过单次暂存上限 6000000——请在脚本内先筛选字段或限制条数后分批保存',
  });
  const overflowDefault = await execTool.execute({ code: 'return hugeData' });
  check(
    Array.isArray(dataOf(overflowDefault).warnings) &&
      String((dataOf(overflowDefault).warnings as string[])[0]).includes('数据暂存失败'),
    '默认暂存意图下的捕获失败告警不静默',
    dataOf(overflowDefault).warnings,
  );

  // —— 显式暂存失败：告警但不影响执行结果返回 ——
  setExecResult({ value: { a: 1 }, rawJsonError: '返回值无法序列化为 JSON：Converting circular structure to JSON' });
  const saveFail = await execTool.execute({ code: 'circular()', saveResult: true });
  check(saveFail.success, '显式暂存失败仍返回执行结果', saveFail.error);
  const saveFailData = dataOf(saveFail);
  eq(saveFailData.dataRef, undefined, '暂存失败不产生 dataRef');
  check(
    Array.isArray(saveFailData.warnings) && String((saveFailData.warnings as string[])[0]).includes('暂存失败'),
    '显式暂存失败带告警',
    saveFailData.warnings,
  );
  eq(saveFailData.result, { a: 1 }, '小结果仍结构化返回');

  // —— 9b. 超时契约（30s 默认 / 300s 上限；描述、校验、引擎三处同源） ——
  {
    const {
      PAGE_EXEC_DEFAULT_TIMEOUT_MS,
      PAGE_EXEC_MAX_TIMEOUT_MS,
      PAGE_EXEC_ENGINE_TIMEOUT_MS,
      PAGE_EXEC_TIMEOUT_SAFETY_MS,
      normalizePageExecTimeout,
      validatePageExecTimeout,
      pageExecEngineTimeout,
    } = await import('../../tools/common/page-exec-timeout');

    eq(PAGE_EXEC_DEFAULT_TIMEOUT_MS, 30_000, '页面求值默认超时 30s');
    eq(PAGE_EXEC_MAX_TIMEOUT_MS, 300_000, '页面求值超时上限 300s');
    eq(
      PAGE_EXEC_ENGINE_TIMEOUT_MS,
      PAGE_EXEC_MAX_TIMEOUT_MS + PAGE_EXEC_TIMEOUT_SAFETY_MS,
      '引擎地板 = 工具上限 + 缓冲',
    );

    // 描述里的默认/上限必须来自契约常量（防三处漂移）
    const schemaDesc = String(execTool.openaiSchema.function.description);
    check(schemaDesc.includes(`默认 ${PAGE_EXEC_DEFAULT_TIMEOUT_MS}ms`), '工具描述含默认超时', schemaDesc.slice(0, 80));
    check(schemaDesc.includes(`上限 ${PAGE_EXEC_MAX_TIMEOUT_MS}ms`), '工具描述含上限超时');
    // 超时≠停止、禁止盲目重放：模型必须知道这两条，否则会重放写操作造成重复提交
    check(schemaDesc.includes('不中断脚本执行'), '工具描述说明超时≠停止', schemaDesc.slice(0, 120));
    check(schemaDesc.includes('禁止直接重放写操作'), '工具描述禁止盲目重放');
    check(schemaDesc.includes('window'), '工具描述说明迟到输出的回收通道');
    const timeoutParamDesc = String(
      (execTool.openaiSchema.function.parameters as { properties?: { timeout?: { description?: string } } })
        .properties?.timeout?.description ?? '',
    );
    check(timeoutParamDesc.includes(String(PAGE_EXEC_DEFAULT_TIMEOUT_MS)), 'timeout 参数描述含默认值');
    check(timeoutParamDesc.includes(String(PAGE_EXEC_MAX_TIMEOUT_MS)), 'timeout 参数描述含上限');

    // 严格校验：越界与非法类型拒绝并给出范围
    eq(validatePageExecTimeout(PAGE_EXEC_MAX_TIMEOUT_MS), null, '上限值本身合法');
    eq(validatePageExecTimeout(PAGE_EXEC_DEFAULT_TIMEOUT_MS), null, '默认值合法');
    check(!!validatePageExecTimeout(300_001), '超上限被拒绝');
    check(!!validatePageExecTimeout(999), '低于下限被拒绝');
    check(!!validatePageExecTimeout('30000'), '字符串 timeout 被拒绝');
    check(!!validatePageExecTimeout(NaN), 'NaN timeout 被拒绝');

    // 归一：合法值原样、越界收敛、非法回落默认
    eq(normalizePageExecTimeout(150_000), 150_000, '合法值原样');
    eq(normalizePageExecTimeout(999), 1_000, '低于下限收敛到下限');
    eq(normalizePageExecTimeout(1_000_000), PAGE_EXEC_MAX_TIMEOUT_MS, '超上限收敛到上限');
    eq(normalizePageExecTimeout(undefined), PAGE_EXEC_DEFAULT_TIMEOUT_MS, '未传回落默认');
    eq(normalizePageExecTimeout('x'), PAGE_EXEC_DEFAULT_TIMEOUT_MS, '非法类型回落默认');

    // 引擎超时：地板恒为 300s+缓冲（应用设置 1 分钟也压不掉），按参数再抬高
    const engineOneMinute = pageExecEngineTimeout({}, 60_000);
    eq(engineOneMinute, PAGE_EXEC_ENGINE_TIMEOUT_MS, '引擎地板不受低应用设置压制');
    const engineThirtyMinutes = pageExecEngineTimeout({}, 30 * 60_000);
    eq(engineThirtyMinutes, 30 * 60_000, '应用设置更高时从设置');
    const engineLongCall = pageExecEngineTimeout({ timeout: PAGE_EXEC_MAX_TIMEOUT_MS }, 60_000);
    eq(engineLongCall, PAGE_EXEC_MAX_TIMEOUT_MS + PAGE_EXEC_TIMEOUT_SAFETY_MS, '按传入 timeout 抬高');
    eq(
      pageExecEngineTimeout({ timeout: '300000' }, 60_000),
      PAGE_EXEC_ENGINE_TIMEOUT_MS,
      '脏 timeout 类型不注入引擎定时器（回落地板）',
    );

    // 工具校验与引擎计算共用同一契约：工具拒 300001，引擎也绝不为它放大
    check(!!validatePageExecTimeout(300_001), '工具层拒绝超上限值');
    check(
      pageExecEngineTimeout({ timeout: 300_001 }, 60_000) <= PAGE_EXEC_ENGINE_TIMEOUT_MS + PAGE_EXEC_TIMEOUT_SAFETY_MS,
      '引擎层对越界 timeout 收敛到契约内',
      pageExecEngineTimeout({ timeout: 300_001 }, 60_000),
    );

    // 工具执行路径：合法 timeout 放行，越界 timeout 在执行前被拒
    setExecResult({ value: 1, rawJson: '1' });
    const okTimeout = await execTool.execute({ code: 'return 1', timeout: PAGE_EXEC_MAX_TIMEOUT_MS });
    check(okTimeout.success, '300s timeout 被工具接受', okTimeout.error);
    const overTimeout = await execTool.execute({ code: 'return 1', timeout: 300_001 });
    check(!overTimeout.success && String(overTimeout.error).includes('300000'), '超上限 timeout 执行前被拒', overTimeout.error);
    const underTimeout = await execTool.execute({ code: 'return 1', timeout: 500 });
    check(!underTimeout.success && String(underTimeout.error).includes('1000'), '低于下限 timeout 执行前被拒', underTimeout.error);
  }

  await dataRefStore.remove('all');
  resetTabStub();
}

// ==================== 12. 页面正文通道：browser_get_page_text / read_website ====================

{
  const { GetPageTextTool } = await import('../../tools/base/page-info-tool');
  const { structuredPagePayload } = await import('../../tools/browser/structured-page-payload');
  const tool = new GetPageTextTool();

  // —— 12a. 荷载序列化自包含（干净作用域求值，闭包逃逸会在此 ReferenceError）——
  const serializedPayload = (0, eval)(`(${structuredPagePayload.toString()})`) as typeof structuredPagePayload;
  check(typeof serializedPayload === 'function', '结构化荷载序列化后可求值为函数');

  // —— 12b. 荷载真实行为（jsdom DOM）——
  {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <h1>主标题</h1>
        <p>段落一 <b>加粗</b> 与 <a href="https://example.com/x">链接</a>。</p>
        <div style="display:none">隐藏内容不应出现</div>
        <svg>SVGTEXT</svg>
        <table>
          <caption>价格表</caption>
          <tr><th rowspan="2">项目</th><th colspan="2">规格</th></tr>
          <tr><td>A</td><td>a|b</td></tr>
        </table>
        <ul><li>普通项<ol start="3"><li>嵌套</li></ol></li><li>尾项</li></ul>
        <menu><li>m1</li><li>m2</li></menu>
        <pre><code class="language-ts">const x = 1;</code></pre>
        <blockquote>引用文本</blockquote>
        <button>提交</button><input type="text" placeholder="搜索关键词">
        <img src="data:image/png;base64,AAAA" alt="噪声"><img src="/real.png" alt="图">
        <div data-host><span slot="x">被分发内容</span></div>
        <p>${'A'.repeat(250)}</p>
        <p>${'-'.repeat(80)}</p>
        <p data-noise></p>
        <table><caption>外层表</caption><tr><th>外A</th><th>外B</th></tr><tr><td data-outer-cell>外1<table><tr><td>内1</td></tr></table></td><td>外2</td></tr></table>
        <details open><summary>更多</summary><p>详情内容</p></details>
      </body></html>`,
      { pretendToBeVisual: true, url: 'https://fixture.example/page' },
    );
    const win = dom.window;
    const doc = win.document;
    const host = doc.querySelector('[data-host]') as HTMLElement;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<p>影子内容</p><slot name="x"></slot>';
    // 带 shadow 的 h2（规范允许的 shadow 宿主）：宿主标题语义必须套用在 shadow 内容上
    const headingHost = doc.createElement('h2');
    doc.body.appendChild(headingHost);
    headingHost.attachShadow({ mode: 'open' }).innerHTML = '<span>影子标题</span>';
    // 直接经 DOM API 注入的文本不做解析期归一：验证 \r 与 PUA/零宽清洗
    const crlfCode = doc.createElement('pre');
    crlfCode.innerHTML = '<code class="language-py"></code>';
    (crlfCode.firstChild as HTMLElement).textContent = 'a\r\nb\r\nc';
    doc.body.appendChild(crlfCode);
    (doc.querySelector('[data-noise]') as HTMLElement).textContent = 'XY​Z W';

    const GLOBAL_KEYS = ['document', 'window', 'Node', 'Element', 'getComputedStyle'] as const;
    const savedGlobals = GLOBAL_KEYS.map(key => ({
      key,
      had: Object.prototype.hasOwnProperty.call(globalThis, key),
      value: (globalThis as Record<string, unknown>)[key],
    }));
    for (const key of GLOBAL_KEYS) (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
    try {
      const payload = serializedPayload();
      const md = payload.markdown;
      check(payload.url === 'https://fixture.example/page' && typeof payload.title === 'string', '荷载返回 frame 元数据');
      check(md.includes('# 主标题'), '标题层级保留');
      check(md.includes('**加粗**') && md.includes('[链接](https://example.com/x)'), '强调与链接目标保留');
      check(!md.includes('隐藏内容'), 'display:none 子树剔除');
      check(!md.includes('SVGTEXT'), 'svg 子树剔除');
      check(md.includes('**价格表**') && md.includes('| 项目 | 规格 |'), '表格 caption 与表头保留');
      check(md.includes('a\\|b'), '单元格竖线转义');
      check(md.includes('| --- | --- | --- |'), '表格分隔行生成');
      check(md.includes('- 普通项') && md.includes('3. 嵌套'), '列表嵌套与有序起始序号保留');
      check(md.includes('```ts\nconst x = 1;\n```'), '代码块语言识别');
      check(md.includes('> 引用文本'), '引用保留');
      check(md.includes('[提交]') && md.includes('[输入框: 搜索关键词]'), '按钮与输入框占位符保留');
      check(!md.includes('base64,AAAA') && !md.includes('![噪声]') && md.includes('/real.png'), 'data: 图片剔除、真实图片保留');
      check(md.includes('影子内容') && md.includes('被分发内容'), 'shadow root 与 slot 分发内容覆盖');
      check(md.includes('## 影子标题'), 'shadow 宿主的标题语义保留在 shadow 内容上');
      check(md.includes('```py\na\nb\nc\n```') && !md.includes('\r'), '代码块内 CRLF 归一为 LF');
      check(md.includes('XYZ W') && !md.includes(String.fromCharCode(0xE000)) && !md.includes(String.fromCharCode(0x2028)), 'PUA 剔除、零宽剔除、行分隔符归一为空格');
      check(md.includes('- m1') && md.includes('- m2'), 'menu 标签按无序列表处理');
      check((md.match(/^\|/gm) ?? []).length === 6 && md.includes('外1内1'), '嵌套表格不污染外层网格（两表各 3 行管线，内层数据并入所在单元格而非独立行）', md.match(/^\|.*$/gm));
      check(md.includes('［长编码串省略］') && !md.includes('A'.repeat(200)), '长编码串折叠');
      check(!md.includes('-'.repeat(60)) && md.includes('-…'), '同字符长连排收敛');
      check(md.includes('**更多**') && md.includes('详情内容'), 'details/summary 保留');
      check(!/\n\n\n/.test(md), '连续空行已收敛');
      check(!/ {3,}/.test(md.replace(/```[\s\S]*?```/g, '')), '围栏外连续空格已收敛');
    } finally {
      for (const item of savedGlobals) {
        if (item.had) (globalThis as Record<string, unknown>)[item.key] = item.value;
        else delete (globalThis as Record<string, unknown>)[item.key];
      }
    }
  }

  // —— 12b2. parent* 范围提取：含容器自身文本 / containerMiss / 精确错误 / 嵌套与 shadow ——
  {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <div id="outside"><p>容器外文本</p></div>
        <div id="art">容器直属文本<p id="in">容器段落</p>
          <div id="nested"><p id="deep">嵌套文本</p></div>
        </div>
      </body></html>`,
      { pretendToBeVisual: true, url: 'https://fixture.example/scope' },
    );
    const win = dom.window;
    const doc = win.document;
    const shadowHost = doc.createElement('div');
    (doc.getElementById('art') as HTMLElement).appendChild(shadowHost);
    shadowHost.attachShadow({ mode: 'open' }).innerHTML = '<p>容器影子文本</p>';
    const GLOBAL_KEYS = ['document', 'window', 'Node', 'Element', 'XPathResult', 'getComputedStyle'] as const;
    const savedScope = GLOBAL_KEYS.map((key) => ({
      key,
      had: Object.prototype.hasOwnProperty.call(globalThis, key),
      value: (globalThis as Record<string, unknown>)[key],
    }));
    for (const key of GLOBAL_KEYS)
      (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
    try {
      // 1) 命中：含容器自身文本、容器外剔除
      const scoped = serializedPayload('#art', '');
      check(!scoped.error && !scoped.containerMiss, '容器命中正常提取', scoped.error);
      check(scoped.markdown.includes('容器直属文本'), '**包含容器自身的文本**（读语义）', scoped.markdown);
      check(scoped.markdown.includes('容器段落'), '容器子树提取');
      check(!scoped.markdown.includes('容器外文本'), '容器外文本剔除');
      // 2) 多容器按文档序合并、嵌套命中不重复（visited 天然去重）
      const multi = serializedPayload('#art, #nested', '');
      eq(multi.markdown.split('嵌套文本').length - 1, 1, '嵌套命中不重复输出');
      check(multi.markdown.includes('容器段落'), '多容器合并保留各自内容');
      // 3) 容器自身的 shadow 树纳入提取
      check(scoped.markdown.includes('容器影子文本'), '容器自身 shadow 树纳入提取');
      // 4) 0 命中 → containerMiss（非错误，由宿主跨 frame 裁决）
      const miss = serializedPayload('#__nope__', '');
      eq(miss.containerMiss, true, '0 命中返回 containerMiss');
      check(!miss.error && miss.markdown === '', 'containerMiss 不是 error 且正文为空');
      // 5) 非法选择器 → 精确错误（分类 + 回显选择器原文）
      const badCss = serializedPayload('div[', '');
      check(
        typeof badCss.error === 'string' && badCss.error.includes('CSS') && badCss.error.includes('div['),
        '非法 CSS 精确报错并回显选择器',
        badCss.error,
      );
      // 6) 双参互斥（注入层纵深防御）
      const both = serializedPayload('#art', '//p');
      check(typeof both.error === 'string' && both.error.includes('互斥'), 'parentSelector/parentXPath 互斥纵深防御');
      // 7) parentXPath 同样按容器裁剪
      const byXPath = serializedPayload('', '//div[@id="art"]');
      check(
        !byXPath.error && byXPath.markdown.includes('容器段落') && !byXPath.markdown.includes('容器外文本'),
        'parentXPath 裁剪结果集',
        byXPath.error,
      );
      // 8) XPath 命中非元素节点 → 精确拒绝（而不是静默当 0 命中）
      const textNodes = serializedPayload('', '//p[@id="in"]/text()');
      check(
        typeof textNodes.error === 'string' && textNodes.error.includes('非元素'),
        'XPath 命中非元素节点精确报错',
        textNodes.error,
      );
      // 9) 非法 XPath → 精确错误
      const badXp = serializedPayload('', '//[');
      check(typeof badXp.error === 'string' && badXp.error.includes('XPath'), '非法 XPath 精确报错', badXp.error);
      // 9b) XPath 仅命中非元素节点 → 明确拒绝（不能混成 containerMiss；jsdom 原生 evaluate）
      const nonElement = serializedPayload('', '//text()');
      check(
        typeof nonElement.error === 'string' && nonElement.error.includes('非元素'),
        '仅命中非元素节点明确拒绝而非 containerMiss',
        nonElement.error,
      );
      check(!nonElement.containerMiss, '非元素命中不伪装成 containerMiss');
      // 10) 零参回归：不传范围 = 整页提取，行为不变
      const full = serializedPayload();
      check(
        !full.containerMiss && full.markdown.includes('容器外文本') && full.markdown.includes('容器段落'),
        '零参行为回归（整页提取不受影响）',
      );
    } finally {
      for (const item of savedScope) {
        if (item.had) (globalThis as Record<string, unknown>)[item.key] = item.value;
        else delete (globalThis as Record<string, unknown>)[item.key];
      }
    }
  }

  // —— 12c. 工具宿主行为（桩替换 executeScript / tabs）——
  const chromeStub = (globalThis as Record<string, unknown>).chrome as Record<string, unknown>;
  const tabsStub = chromeStub.tabs as Record<string, unknown>;
  const scriptingStub = chromeStub.scripting as Record<string, unknown>;
  const originalTabs = { ...tabsStub };
  const originalExecuteScript = scriptingStub.executeScript;
  const frameResult = (markdown: string, extra: Record<string, unknown> = {}) => ({
    frameId: 0,
    result: { markdown, truncated: false, shadowRoots: 0, url: 'https://example.com/', title: '', ...extra },
  });
  // 交付契约：CSV 多列单行（content,page,totalPages,ref），解析后取列值断言
  const { parseCsv } = await import('../../utils/python-workspace/tabular');
  const csvRow = (data: AnyRecord): Record<string, string> => {
    const table = parseCsv(String(data.content ?? ''));
    const row = table.rows[0] ?? [];
    return Object.fromEntries(table.headers.map((key, index) => [key, row[index] ?? '']));
  };
  try {
    await dataRefStore.remove('all');
    scriptingStub.executeScript = (async () => [frameResult('# 短文\n\n正文段落。')]) as typeof scriptingStub.executeScript;

    // 短文：全量返回，不暂存
    resetTabStub();
    const short = await tool.execute({});
    const shortData = dataOf(short);
    const shortRow = csvRow(shortData);
    check(short.success === true, '短文读取成功', short.error);
    eq(shortRow.content, '# 短文\n\n正文段落。', '短文正文完整');
    eq(shortRow.page, '1', '短文页码为 1');
    eq(shortRow.totalPages, '1', '短文总页数为 1');
    eq(shortRow.ref, '', '短文不产生缓存引用');
    eq((await dataRefStore.list()).length, 0, '短文不污染暂存区');

    // 多 frame：主 frame 置首 + FrameId 标头
    resetTabStub();
    scriptingStub.executeScript = (async () => [
      { frameId: 7, result: { markdown: 'iframe 正文', truncated: false, shadowRoots: 0, url: 'https://embed.example/', title: '嵌入' } },
      frameResult('主框架正文', { title: '主页面' }),
    ]) as typeof scriptingStub.executeScript;
    const multi = await tool.execute({});
    const multiContent = csvRow(dataOf(multi)).content;
    check(
      multiContent.startsWith('# 主页面') &&
        multiContent.includes('[FrameId=0 | https://example.com/]') &&
        multiContent.includes('[FrameId=7 | https://embed.example/]') &&
        multiContent.indexOf('主框架正文') < multiContent.indexOf('iframe 正文'),
      '多 frame：标题 + FrameId 标头 + 主 frame 置首',
      multiContent.slice(0, 120),
    );

    // 空 frame 不进入正文段：只剩一个有内容的 frame 时不加 FrameId 标头
    resetTabStub();
    scriptingStub.executeScript = (async () => [
      frameResult('唯一有内容的 frame 正文', { title: '页' }),
      { frameId: 3, result: { markdown: '', truncated: false, shadowRoots: 0, url: 'https://empty.example/', title: '' } },
    ]) as typeof scriptingStub.executeScript;
    const withEmpty = await tool.execute({});
    const withEmptyContent = csvRow(dataOf(withEmpty)).content;
    check(
      withEmptyContent.startsWith('# 页') && !withEmptyContent.includes('[FrameId='),
      '空 frame 不产生标头：唯一内容 frame 直接输出正文',
      withEmptyContent.slice(0, 80),
    );

    // 超长：自动缓存 ref + 分页（含代理项边界：页界恰逢增补平面前半）
    resetTabStub();
    // 页界（第 3000 个 UTF-16 单元）正好落在 🙂 的高位代理上：两页都不得拆开代理对
    const emojiDoc = 'a'.repeat(2999) + '🙂' + 'b'.repeat(1000);
    scriptingStub.executeScript = (async () => [frameResult(emojiDoc)]) as typeof scriptingStub.executeScript;
    const long1 = await tool.execute({});
    const long1Row = csvRow(dataOf(long1));
    check(typeof long1Row.ref === 'string' && long1Row.ref.length === 8, '超长正文返回 8 位 ref', long1Row.ref);
    eq(long1Row.totalPages, '2', '超长正文总页数为 2');
    eq(long1Row.page, '1', '默认返回第 1 页');
    eq(long1Row.content, 'a'.repeat(2999), '第 1 页在代理项边界回退（不含半个 🙂）');
    eq((await dataRefStore.list()).length, 1, '超长正文已入暂存区');

    // ref 分页续读：不访问页面（executeScript 抛错也不影响）
    scriptingStub.executeScript = (async () => { throw new Error('ref 模式不应注入页面'); }) as typeof scriptingStub.executeScript;
    const long2 = await tool.execute({ ref: long1Row.ref, page: 2 });
    const long2Row = csvRow(dataOf(long2));
    check(long2.success === true, 'ref 模式读取成功', long2.error);
    eq(long2Row.page, '2', 'ref 模式返回指定页');
    eq(long2Row.ref, long1Row.ref, 'ref 模式回显同一引用');
    eq(
      long1Row.content + long2Row.content,
      emojiDoc,
      '两页拼接无损还原全文（代理项跨页配对）',
    );

    // 直接指定 page>1（现场提取 + 缓存后返回该页）
    resetTabStub();
    scriptingStub.executeScript = (async () => [frameResult(emojiDoc)]) as typeof scriptingStub.executeScript;
    const page2Direct = await tool.execute({ page: 2 });
    const page2Row = csvRow(dataOf(page2Direct));
    check(page2Direct.success === true && page2Row.page === '2', '直接指定页码返回该页', page2Direct.error);
    eq(page2Row.content, '🙂' + 'b'.repeat(1000), '第 2 页从被回退的代理项开始（代理对完整）');

    // 参数与模式互斥防御
    const conflicts = [
      [{ ref: 'abcd1234', url: 'https://example.com/' }, /互斥/],
      [{ ref: 'abcd1234', tabId: 1 }, /互斥/],
      [{ url: 'https://example.com/', tabId: 1 }, /互斥/],
      [{ url: 'ftp://example.com/' }, /http\/https/],
      [{ url: ['https://example.com/'] }, /单个 URL/],
      [{ url: 'https://example.com/' + 'a'.repeat(9000) }, /url 过长/],
      [{ ref: 123 }, /字符串/],
      [{ page: 0 }, /≥1/],
      [{ page: 'abc' }, /≥1/],
      [{ tabId: -1 }, /非负整数/],
      [{ unknownKey: 1 }, /未知参数/],
      [[1, 2], /参数必须是对象/],
      [null, /参数必须是对象/],
      ['x', /参数必须是对象/],
    ] as const;
    for (const [badArgs, pattern] of conflicts) {
      const rejected = await tool.execute(badArgs as never);
      check(rejected.success === false && pattern.test(rejected.error ?? ''), `参数防御：${JSON.stringify(badArgs)}`, rejected.error);
    }

    // 页码越界：现场与缓存两条路径都给出可自纠的范围提示
    resetTabStub();
    scriptingStub.executeScript = (async () => [frameResult('# 短文')]) as typeof scriptingStub.executeScript;
    const outOfRange = await tool.execute({ page: 5 });
    check(outOfRange.success === false && /超出范围/.test(outOfRange.error ?? ''), '现场页码越界报错', outOfRange.error);
    const refOutOfRange = await tool.execute({ ref: long1Row.ref, page: 99 });
    check(refOutOfRange.success === false && /超出范围/.test(refOutOfRange.error ?? ''), '缓存页码越界报错', refOutOfRange.error);

    // ref 指向非本工具批次（records 数据）与不存在的引用
    const alien = await dataRefStore.save([{ a: 1 }], '脚本批次');
    if (alien.ok) {
      const wrongKind = await tool.execute({ ref: alien.meta.id });
      check(wrongKind.success === false && /不是页面正文批次/.test(wrongKind.error ?? ''), '拒绝读取其它工具的数据批次', wrongKind.error);
    }
    const missingRef = await tool.execute({ ref: 'zzzzzzzz' });
    check(missingRef.success === false && /不存在或已过期/.test(missingRef.error ?? ''), '不存在的 ref 报错', missingRef.error);

    // url 模式：后台建标签页 → 提取 → 关闭
    resetTabStub();
    let createdTabId = 0;
    const removedTabIds: number[] = [];
    let injectedTabId = 0;    let createdActive: boolean | undefined;
    tabsStub.create = (async (props: { url?: string; active?: boolean }) => {
      createdTabId = 99;
      createdActive = props.active;
      return { id: 99, url: props.url, status: 'complete' };
    }) as typeof tabsStub.create;
    tabsStub.get = (async (tabId: number) => ({ id: tabId, url: 'https://target.example/', status: 'complete' })) as typeof tabsStub.get;
    tabsStub.remove = (async (tabId: number) => { removedTabIds.push(tabId); }) as typeof tabsStub.remove;
    scriptingStub.executeScript = (async (options: { target?: { tabId?: number } }) => {
      injectedTabId = options?.target?.tabId ?? 0;
      return [frameResult('# 目标页\n\n内容', { url: 'https://target.example/' })];
    }) as typeof scriptingStub.executeScript;
    const byUrl = await tool.execute({ url: 'https://target.example/' });
    const byUrlData = dataOf(byUrl);
    check(
      byUrl.success === true && createdTabId === 99 && injectedTabId === 99 && createdActive === true,
      'url 模式：前台打开（激活标签页）后提取，标签页保留不关闭',
      { createdTabId, injectedTabId, createdActive, removedTabIds },
    );
    check(
      !removedTabIds.includes(99),
      'url 模式：不得自动关闭用户可见的标签页（人机验证需用户手动完成）',
      { removedTabIds },
    );
    check(csvRow(byUrlData).content.includes('# 目标页'), 'url 模式正文正确');

    // url 与当前活动标签页完全同址：直接读当前页，不开重复标签页
    resetTabStub();
    let dedupCreated = 0, dedupInjected = 0;
    tabsStub.create = (async () => { dedupCreated++; return { id: 55, url: 'about:blank' }; }) as typeof tabsStub.create;
    tabsStub.remove = (async () => undefined) as typeof tabsStub.remove;
    scriptingStub.executeScript = (async (options: { target?: { tabId?: number } }) => {
      dedupInjected = options?.target?.tabId ?? 0;
      return [frameResult('# 当前页', { title: '当前页' })];
    }) as typeof scriptingStub.executeScript;
    const dedup = await tool.execute({ url: 'https://example.com/' });
    check(
      dedup.success === true && dedupCreated === 0 && dedupInjected === 1,
      'url 与当前页同址时去重：不开新标签页、直接注入当前标签页',
      { dedupCreated, dedupInjected },
    );

    // 人机验证 / 风控拦截页：必须显式告知模型「需要人工验证」，不得把挑战页
    // 文本当作正文事实静默返回
    resetTabStub();
    tabsStub.create = (async (props: { url?: string }) => ({ id: 77, url: props.url, status: 'complete' })) as typeof tabsStub.create;
    tabsStub.get = (async (tabId: number) => ({ id: tabId, url: 'https://guarded.example/', status: 'complete' })) as typeof tabsStub.get;
    scriptingStub.executeScript = (async () => [
      frameResult('# Just a moment...\n\n正在进行安全验证，请稍候。', { url: 'https://guarded.example/', title: 'Just a moment...' }),
    ]) as typeof scriptingStub.executeScript;
    const challenged = await tool.execute({ url: 'https://guarded.example/' });
    const challengedData = dataOf(challenged);
    check(
      challenged.success === true && challengedData.verificationRequired === true,
      '人机验证页：显式标记 verificationRequired',
      challengedData,
    );
    check(
      Array.isArray(challengedData.warnings) && challengedData.warnings.some((w: string) => /人机验证/.test(w)),
      '人机验证页：warnings 说明需人工验证',
      challengedData.warnings,
    );

    // 误判防线：正常短文里出现「安全验证」「请稍候」等通用措辞**不得**被判成
    // 验证页——把真实内容当验证页丢弃，比漏判更糟
    resetTabStub();
    tabsStub.create = (async (props: { url?: string }) => ({ id: 78, url: props.url, status: 'complete' })) as typeof tabsStub.create;
    tabsStub.get = (async (tabId: number) => ({ id: tabId, url: 'https://normal.example/', status: 'complete' })) as typeof tabsStub.get;
    scriptingStub.executeScript = (async () => [
      frameResult(
        '# 登录安全验证指南\n\n许多站点在登录前会弹出安全验证，请稍候片刻再继续。这是正常说明文。',
        { url: 'https://normal.example/', title: '登录安全验证指南' },
      ),
    ]) as typeof scriptingStub.executeScript;
    const normalPage = await tool.execute({ url: 'https://normal.example/' });
    const normalData = dataOf(normalPage);
    check(
      normalPage.success === true && normalData.verificationRequired === undefined,
      '正常短文含验证类措辞：不得误判为验证页',
      normalData,
    );

    // 复用来的标签页在等待期间被用户关掉：必须放弃复用、转走新建分支，
    // 而不是拿着已消失的 tabId 去注入（只会得到一句无信息量的报错）
    resetTabStub();
    let createdAfterVanish = 0;
    tabsStub.query = (async () => [
      { id: 66, url: 'https://vanish.example/', status: 'complete', windowId: 1 },
    ]) as typeof tabsStub.query;
    tabsStub.update = (async () => undefined) as typeof tabsStub.update;
    tabsStub.get = (async (tabId: number) => {
      if (tabId === 66) throw new Error('tab gone');
      return { id: tabId, url: 'https://vanish.example/', status: 'complete', windowId: 1 };
    }) as typeof tabsStub.get;
    tabsStub.create = (async (props: { url?: string }) => {
      createdAfterVanish++;
      return { id: 79, url: props.url, status: 'complete' };
    }) as typeof tabsStub.create;
    scriptingStub.executeScript = (async (options: { target?: { tabId?: number } }) => {
      if (options?.target?.tabId !== 79) throw new Error('injected into a dead tab');
      return [frameResult('# 新开的页面', { url: 'https://vanish.example/' })];
    }) as typeof scriptingStub.executeScript;
    const afterVanish = await tool.execute({ url: 'https://vanish.example/' });
    check(
      afterVanish.success === true && createdAfterVanish === 1 && csvRow(dataOf(afterVanish)).content.includes('新开的页面'),
      '复用标签页消失：转走新建分支并从新标签页提取',
      { createdAfterVanish, error: afterVanish.error },
    );
    resetTabStub();
    // 还原注入桩：后续用例（受限页面等）依赖各自的脚本注入行为
    scriptingStub.executeScript = (async () => [frameResult('# 目标页\n\n内容', { url: 'https://target.example/' })]) as typeof scriptingStub.executeScript;
    tabsStub.query = originalTabs.query;

    // 受限页面（chrome://）拒绝注入
    resetTabStub();
    tabStub.tabs = [{ id: 1, url: 'chrome://settings/', status: 'complete', windowId: 1 }];
    const restricted = await tool.execute({});
    check(restricted.success === false && /RESTRICTED_PAGE/.test(restricted.error ?? ''), '受限页面拒绝并提示', restricted.error);
  } finally {
    Object.assign(tabsStub, originalTabs);
    scriptingStub.executeScript = originalExecuteScript;
    await dataRefStore.remove('all');
    resetTabStub();
  }
}

// ==================== 12d. read_website：同源提取 + content/*.md 落盘 ====================

{
  const { ReadWebsiteTool } = await import('../../tools/base/read-website-tool');
  const { readWorkspaceTextFile } = await import('../../utils/python-workspace/workspace-files');
  const { chatDatabase } = await import('../../entrypoints/sidepanel/core/context/chat-database');
  const { parseCsv } = await import('../../utils/python-workspace/tabular');
  const chromeStub = (globalThis as Record<string, unknown>).chrome as Record<string, unknown>;
  const tabsStub = chromeStub.tabs as Record<string, unknown>;
  const scriptingStub = chromeStub.scripting as Record<string, unknown>;
  const originalTabs = { ...tabsStub };
  const originalExecuteScript = scriptingStub.executeScript;
  const frameResult = (markdown: string, extra: Record<string, unknown> = {}) => ({
    frameId: 0,
    result: { markdown, truncated: false, shadowRoots: 0, url: 'https://example.com/', title: '', ...extra },
  });
  const csvRow = (data: AnyRecord): Record<string, string> => {
    const table = parseCsv(String(data.content ?? ''));
    const row = table.rows[0] ?? [];
    return Object.fromEntries(table.headers.map((key, index) => [key, row[index] ?? '']));
  };
  const chatId = 'read-website-test';
  await chatDatabase.createSession({
    chatId,
    title: 'read_website',
    createdAt: 1,
    updatedAt: 1,
    messageCount: 0,
    lastMessagePreview: '',
    agentName: 'default',
  } as never);
  const tool = new ReadWebsiteTool();
  try {
    resetTabStub();
    tabStub.tabs = [{ id: 1, url: 'https://docs.example/guide', status: 'complete', windowId: 1 }];
    // 结构化荷载的 markdown 不含页面标题（标题由组装层统一加 # 前缀）
    const body = '正文段落。'.repeat(800);
    const doc = '# 标题\n\n' + body;
    scriptingStub.executeScript = (async () => [
      frameResult(body, { title: '标题', url: 'https://docs.example/guide' }),
    ]) as typeof scriptingStub.executeScript;

    const first = await tool.execute({}, { chatId });
    check(first.success === true, 'read_website 读取成功', first.error);
    const firstRow = csvRow(dataOf(first));
    eq(firstRow.page, '1', 'read_website 默认第 1 页');
    eq(firstRow.totalPages, '2', 'read_website 按 3000 字符分页');
    check(
      /^content\/docs-example-guide-[a-z]{4}\.md$/.test(firstRow.path),
      '落盘路径 = content/<url-slug>-<4 位随机字母>.md',
      firstRow.path,
    );
    eq(firstRow.content, doc.slice(0, 3000), '第 1 页恰为前 3000 字符');
    const stored = await readWorkspaceTextFile(chatId, firstRow.path);
    eq(stored.content, doc, '落盘文件保存完整正文（未被分页截断）');

    // 续读统一走 file_util：不再访问页面，也不再有 path+page 参数通道
    const { FileUtilTool } = await import('../../tools/file-util/file-util-tool');
    const fileTool = new FileUtilTool();
    scriptingStub.executeScript = (async () => {
      throw new Error('续读模式不应注入页面');
    }) as typeof scriptingStub.executeScript;
    const second = await fileTool.execute({ action: 'read', path: firstRow.path, index: 2 }, { chatId });
    check(second.success === true, 'file_util 续读成功', second.error);
    // file_util 的正文只经 result.content[].text 返回（data 只承载元信息）：
    // 文本结构为「头部 + 可选注记 + \n\n + 页体 + 尾部提示」，这里取页体比较
    const secondText = (second.content ?? [])
      .map((block) => (block as { text?: unknown }).text)
      .filter((text): text is string => typeof text === 'string')
      .join('');
    const secondPage = secondText
      .slice(secondText.indexOf('\n\n') + 2)
      .replace(/\n\n\[(?:未完|已到最后一页)[^\]]*\]$/, '');
    eq(secondPage, doc.slice(3000), '第 2 页为剩余正文');
    eq(firstRow.content + secondPage, doc, '两页拼接无损还原全文');

    const overPage = await fileTool.execute({ action: 'read', path: firstRow.path, index: 9 }, { chatId });
    check(overPage.success === false && /超出范围/.test(overPage.error ?? ''), '续读页码越界报错', overPage.error);

    const diagnosticPath = dataOf(first).frameDiagnosticsPath as string;
    check(typeof diagnosticPath === 'string', '归档保留诊断旁文件路径');
    const diagnosticFile = await readWorkspaceTextFile(chatId, diagnosticPath);
    const diagnostic = JSON.parse(diagnosticFile.content);
    eq(diagnostic.version, 1, '诊断旁文件版本可读');
    eq(diagnostic.contentSha256.length, 64, '诊断旁文件绑定正文指纹');

    // 短内容不落盘：直接内联返回
    resetTabStub();
    scriptingStub.executeScript = (async () => [
      frameResult('太短', { title: '短', url: 'https://short.example/' }),
    ]) as typeof scriptingStub.executeScript;
    const shortDoc = await tool.execute({}, { chatId });
    const shortRow = csvRow(dataOf(shortDoc));
    eq(shortRow.path, '', '不足 100 字符不落盘');
    eq(shortRow.content, '# 短\n\n太短', '短内容仍内联返回');
    // 内容块可能是 text/image 联合：只取 text 块（与 extractContentText 同口径）
    const shortText = (shortDoc.content ?? [])
      .map((block) => (block as { text?: unknown }).text)
      .filter((text): text is string => typeof text === 'string')
      .join('\n');
    check(shortText.includes('未落盘'), '短内容说明未落盘原因', shortText);

    // 验证页/风控页不落盘（不是可用事实），只标记 verificationRequired
    resetTabStub();
    scriptingStub.executeScript = (async () => [
      frameResult('Please verify you are human. ' + 'x'.repeat(200), {
        title: 'Just a moment...',
        url: 'https://challenge.example/',
      }),
    ]) as typeof scriptingStub.executeScript;
    const challengeDoc = await tool.execute({}, { chatId });
    const challengeRow = csvRow(dataOf(challengeDoc));
    eq(challengeRow.path, '', '验证页不落盘');
    eq(dataOf(challengeDoc).verificationRequired, true, '验证页标记 verificationRequired');
    check(
      String(dataOf(challengeDoc).archiveSkipped ?? '').includes('验证'),
      '验证页说明未落盘原因',
      dataOf(challengeDoc).archiveSkipped,
    );

    // 全 frame 空正文（如纯 canvas 页面）：给可执行的替代方案，而不是返回标题空壳
    resetTabStub();
    scriptingStub.executeScript = (async () => [
      frameResult('   ', { title: '画布页', url: 'https://canvas.example/' }),
    ]) as typeof scriptingStub.executeScript;
    const emptyText = await tool.execute({});
    check(
      emptyText.success === false && /EMPTY_TEXT/.test(emptyText.error ?? ''),
      '空正文返回 EMPTY_TEXT 并提示截图/等待渲染',
      emptyText.error,
    );
    check(
      /画布页/.test(emptyText.error ?? '') && /screenshot/.test(emptyText.error ?? ''),
      '空正文错误包含标题与替代方案',
      emptyText.error,
    );

    // ── 范围提取（parent*/frameId）宿主行为 ──
    // 桩协议与 frame-read 对齐：allFrames 仅用于发现探测（行需带各 frameId），
    // 真实注入按 frameIds 定向——桩按目标 frame 返回对应行，frame-read 再按
    // frameId 过滤。因此「按帧供行」是正确姿势，而不是按 target 分支二选一。
    resetTabStub();
    // 可变盒子：局部 let 会被 CFA 收窄成 null（闭包内赋值不还原），读回时退化成 never
    const lastExecOptions: { current: Record<string, any> | null } = { current: null };
    let execCount = 0;
    const rowFor = (frameId: number): Record<string, unknown> =>
      frameId === 7
        ? { frameId: 7, result: { markdown: '', truncated: false, shadowRoots: 0, url: 'https://embed.example/', title: '', containerMiss: true } }
        : { frameId: 0, result: { markdown: '容器内正文', truncated: false, shadowRoots: 0, url: 'https://docs.example/guide', title: '标题' } };
    scriptingStub.executeScript = (async (options: Record<string, any>) => {
      execCount++;
      const frameIds = Array.isArray(options.target?.frameIds)
        ? (options.target.frameIds as number[])
        : null;
      if (frameIds) {
        lastExecOptions.current = options; // 只记真实注入（探测调用 target.allFrames 且 args 为空）
        return frameIds.map(rowFor);
      }
      // 发现探测（allFrames）：注册 frame0（命中）与 frame7（缺席）
      return [rowFor(0), rowFor(7)];
    }) as typeof scriptingStub.executeScript;

    const scopedOk = await tool.execute({ parentSelector: '#main' }, { chatId });
    check(scopedOk.success === true, '范围提取成功（缺席 frame 静默跳过）', scopedOk.error);
    eq(String(lastExecOptions.current?.args?.[0]), '#main', 'parentSelector 透传进注入参数');
    eq(String(lastExecOptions.current?.args?.[1] ?? ''), '', 'parentXPath 未传时为空串（纵深防御默认值）');
    const scopedRow = csvRow(dataOf(scopedOk));
    check(scopedRow.content.includes('容器内正文'), '正文来自命中容器的 frame', scopedRow.content.slice(0, 80));
    check(
      !JSON.stringify(dataOf(scopedOk)).includes('PAYLOAD_ERROR'),
      '缺席 frame 不产生 PAYLOAD_ERROR 误报',
    );

    // 全部 frame 未命中 → PARENT_CONTAINER_NOT_FOUND（回显选择器，绝不回退整页）
    scriptingStub.executeScript = (async (options: Record<string, any>) => {
      execCount++;
      const missRow = (frameId: number) => ({
        frameId,
        result: { markdown: '', truncated: false, shadowRoots: 0, url: '', title: '', containerMiss: true },
      });
      const frameIds = Array.isArray(options.target?.frameIds)
        ? (options.target.frameIds as number[])
        : [0, 7];
      return frameIds.map(missRow);
    }) as typeof scriptingStub.executeScript;
    const allMiss = await tool.execute({ parentSelector: '#__anx_no_such__' }, { chatId });
    check(
      allMiss.success === false && /PARENT_CONTAINER_NOT_FOUND/.test(allMiss.error ?? ''),
      '全 frame 未命中报 PARENT_CONTAINER_NOT_FOUND',
      allMiss.error,
    );
    check(/#__anx_no_such__/.test(allMiss.error ?? ''), '错误回显容器选择器（可定位）', allMiss.error);
    check(/省略 parent 参数/.test(allMiss.error ?? ''), '错误给出可执行的下一步', allMiss.error);

    // 帧级硬错误（非法选择器）按精确原因透出，而不是笼统 EMPTY_TEXT
    scriptingStub.executeScript = (async (options: Record<string, any>) => {
      execCount++;
      const errRow = (frameId: number) => ({
        frameId,
        result: {
          markdown: '', truncated: false, shadowRoots: 0, url: '', title: '',
          error: 'parentSelector 不是合法的 CSS 选择器：Unexpected end of input（选择器：div[）',
        },
      });
      const frameIds = Array.isArray(options.target?.frameIds)
        ? (options.target.frameIds as number[])
        : [0];
      return frameIds.map(errRow);
    }) as typeof scriptingStub.executeScript;
    const badScope = await tool.execute({ parentSelector: 'div[' }, { chatId });
    check(
      badScope.success === false && /不是合法的 CSS 选择器/.test(badScope.error ?? ''),
      '非法选择器的精确帧级错误透出到工具错误',
      badScope.error,
    );

    // frameId：不存在 → FRAME_NOT_FOUND；存在 → 单帧提取
    scriptingStub.executeScript = (async (options: Record<string, any>) => {
      execCount++;
      lastExecOptions.current = options;
      const frameIds = (options.target?.frameIds ?? []) as number[];
      if (frameIds.includes(9)) return []; // 该 frame 无结果 → frame-read NO_RESULT
      return frameIds.map((id) => ({ frameId: id, result: { markdown: '单帧正文', truncated: false, shadowRoots: 0, url: 'https://docs.example/guide', title: '单帧' } }));
    }) as typeof scriptingStub.executeScript;
    const frameMissing = await tool.execute({ frameId: 9 }, { chatId });
    check(
      frameMissing.success === false && /FRAME_NOT_FOUND/.test(frameMissing.error ?? '') && /frameId=9/.test(frameMissing.error ?? ''),
      '不存在的 frameId 报 FRAME_NOT_FOUND 并回显编号',
      frameMissing.error,
    );
    check(
      /省略 frameId|browser_tabs/.test(frameMissing.error ?? ''),
      'FRAME_NOT_FOUND 给出可执行的下一步',
      frameMissing.error,
    );
    const frameOk = await tool.execute({ frameId: 0 }, { chatId });
    check(frameOk.success === true, 'frameId=0 单帧提取成功', frameOk.error);
    check(csvRow(dataOf(frameOk)).content.includes('单帧正文'), '单帧提取正文正确');
    eq((lastExecOptions.current?.target?.frameIds as number[] | undefined)?.[0], 0, 'frameId 限定注入目标 frame');

    // 参数防御：错误必须在触碰页面前给出可自纠原因
    for (const [badArgs, pattern] of [
      [{ path: 'outputs/x.md' }, /续读模式已下线|未知参数/],
      [{ bogus: 1 }, /未知参数/],
      [[], /参数必须是对象/],
      [{ page: 0 }, /≥1/],
      [{ parentSelector: '#a', parentXPath: '//b' }, /只能二选一/],
      [{ parentSelector: 123 }, /必须是字符串/],
      [{ parentXPath: ['//a'] }, /必须是字符串/],
      [{ parentSelector: 'x'.repeat(2001) }, /过长/],
      [{ frameId: -1 }, /非负整数/],
      [{ frameId: 1.5 }, /非负整数/],
    ] as const) {
      const beforeExec = execCount;
      const rejected = await tool.execute(badArgs as never, { chatId });
      check(
        rejected.success === false && pattern.test(rejected.error ?? ''),
        `read_website 参数防御：${JSON.stringify(badArgs).slice(0, 120)}`,
        rejected.error,
      );
      eq(execCount, beforeExec, `参数防御不触发页面注入：${JSON.stringify(badArgs).slice(0, 60)}`);
    }
  } finally {
    Object.assign(tabsStub, originalTabs);
    scriptingStub.executeScript = originalExecuteScript;
    resetTabStub();
    await chatDatabase.deleteSession(chatId).catch(() => undefined);
  }
}

// ==================== 2c. 成功响应载荷单份契约（buildSuccessPayload） ====================

{
  const { buildSuccessPayload } = await import('../../common/tool-handler');
  const big = '正文内容'.repeat(2_000); // 约 8000 字符，模拟页面正文
  const payload = buildSuccessPayload({ textContent: big, totalChars: big.length, ok: true }, '已提取正文');
  const contentText = (payload.content[0]?.text ?? '');
  // content 是摘要、不是 data 的副本——同一份载荷在模型上下文里只出现一次
  check(contentText !== JSON.stringify(payload.data, null, 2), 'content 不是 data 的 JSON 副本');
  check(payload.data.textContent === big, 'data 承载完整载荷（信息不丢）');
  check(
    !contentText.includes(big.slice(0, 500)),
    'content 不复制正文（正文只在 data 里）',
    contentText.slice(0, 120),
  );
  check(contentText.includes('已提取正文'), 'content 保留一句话结论（message）');
  check(
    contentText.includes('textContent') && contentText.includes('totalChars'),
    'content 给出字段名清单，模型知道去 data 翻哪个键',
    contentText,
  );
  // 小载荷不必附字段清单（否则摘要只是等量复制）
  const small = buildSuccessPayload({ ok: true }, '完成');
  eq((small.content[0]?.text ?? ''), '完成', '小载荷的 content 就是 message');

  // 防御：载荷含循环引用时摘要降级为纯 message，绝不让「算摘要」把整次
  // 工具调用带崩（载荷本身仍原样在 data 里）
  const cyclic: Record<string, unknown> = { note: '循环引用载荷' };
  cyclic.self = cyclic;
  let cyclicPayload: ReturnType<typeof buildSuccessPayload> | null = null;
  try {
    cyclicPayload = buildSuccessPayload(cyclic, '带循环引用');
  } catch (error) {
    check(false, '循环引用载荷：buildSuccessPayload 不得抛错', String(error));
  }
  if (cyclicPayload) {
    eq((cyclicPayload.content[0]?.text ?? ''), '带循环引用', '循环引用载荷：摘要降级为纯 message');
    eq((cyclicPayload.data as Record<string, unknown>).note, '循环引用载荷', '循环引用载荷：data 原样承载');
  }
}

// ==================== 2d. 对外载荷投影（projectToolPayload / primary 通道） ====================
// 外部调用方与工具面板共用同一口径：哪条通道是正题由生产者声明，
// 消费方只取一份——同一份事实不在外部响应里出现两次，也不丢信息。

{
  const { projectToolPayload, primaryChannelOf, extractContentText, buildSuccessPayload } =
    await import('../../common/tool-handler');

  // ① 默认（正题在 data）：返回 data，且不再重复 content 里的摘要
  const viaPayload = buildSuccessPayload({ textContent: '正文' }, '已读取');
  eq(primaryChannelOf(viaPayload), 'data', 'buildSuccessPayload 声明 data 为正题');
  const projectionData = projectToolPayload({ success: true, ...viaPayload });
  eq(projectionData.kind, 'payload', '默认结果可投影');
  if (projectionData.kind === 'payload') {
    eq(projectionData.value.textContent, '正文', '默认投影返回 data');
    check(!JSON.stringify(projectionData.value).includes('完整载荷见 data'), '投影不带 content 摘要（不双份）');
  }

  // ② 正题在 content（如 web_search 结果表）：返回「元数据 + 正文」，两边不丢
  const searchLike = {
    success: true,
    primary: 'content' as const,
    content: [{ type: 'text' as const, text: '| title |\n| --- |\n| a |' }],
    data: { navigation: { success: true }, results: { count: 1 } },
  };
  eq(primaryChannelOf(searchLike), 'content', 'primary 显式声明 content');
  const projectionContent = projectToolPayload(searchLike);
  eq(projectionContent.kind, 'payload', 'content 正题结果可投影');
  if (projectionContent.kind === 'payload') {
    eq(projectionContent.value.text, '| title |\n| --- |\n| a |', '投影保留正文');
    eq((projectionContent.value.results as { count?: number })?.count, 1, '投影保留事实元数据');
  }

  // ③ 历史形态（content 里放的是 data 的 JSON 副本）：按原样返回，老客户端不变
  const legacy = {
    success: true,
    content: [{ type: 'text' as const, text: JSON.stringify({ a: 1 }, null, 2) }],
  };
  const projectionLegacy = projectToolPayload(legacy);
  eq(projectionLegacy.kind, 'payload', '历史形态可投影');
  if (projectionLegacy.kind === 'payload') {
    eq(projectionLegacy.value.a, 1, '历史形态按原样返回解析结果');
  }

  // ④ 正题在 content、data 只有元数据：可读原因在正文，元数据一并保留
  //    （note/plan 的失败形态；会话引擎另按 success=false 保证 error 字段在场）
  const structuredFailure = projectToolPayload({
    success: false,
    isError: true,
    error: '原因：X',
    data: { errorKind: '参数错误' },
    primary: 'content' as const,
    content: [{ type: 'text' as const, text: '失败原因与处置建议' }],
  });
  eq(structuredFailure.kind, 'payload', '有 data 的失败结果同样可投影');
  if (structuredFailure.kind === 'payload') {
    eq(structuredFailure.value.errorKind, '参数错误', '失败结果保留错误元数据');
    eq(structuredFailure.value.text, '失败原因与处置建议', '失败结果保留可读正文');
  }

  // ⑤ 两者皆无的错误结果：抛出可读错误，而不是吞成空对象
  const bareError = projectToolPayload({ success: false, isError: true, error: '彻底失败' });
  eq(bareError.kind, 'error', '无载荷的错误结果应抛出');
  if (bareError.kind === 'error') eq(bareError.error, '彻底失败', '错误信息可读');

  // ⑥ 空结果：不抛错，返回空载荷
  const empty = projectToolPayload({ success: true });
  eq(empty.kind, 'payload', '空结果不抛错');

  // ⑦ extractContentText：只取文本块、跳过图片等非文本块，非数组输入不炸
  eq(extractContentText(undefined), '', '缺失 content 返回空串');
  eq(extractContentText(null as unknown as undefined), '', 'null content 返回空串');
  eq(extractContentText('not-an-array' as unknown as undefined), '', '非数组 content 返回空串');
  eq(
    extractContentText([
      { type: 'text', text: '第一段' },
      { type: 'image', source: { type: 'base64' } } as never,
      { type: 'text', text: '第二段' },
      { type: 'text', text: 123 as unknown as string },
    ]),
    '第一段\n第二段',
    '只拼接文本块并跳过非法文本',
  );
}

// ==================== 15. 数据格式与落盘契约（CSV 编解码 + 新参数声明） ====================
{
  const { serializeCsv, parseCsv, csvToRecords } = await import(
    '../../utils/python-workspace/tabular'
  );
  const rows = [
    ['含,逗号', '含"引号"', '多\n行'],
    ['', ' 空格 ', 'x'],
  ];
  const table = parseCsv(serializeCsv(['A', 'B', 'C'], rows));
  eq(table.headers, ['A', 'B', 'C'], 'CSV 表头往返');
  eq(table.rows, rows, 'CSV 引号/逗号/换行往返');
  eq(table.rows.length, 2, 'CSV 末尾空行不产生数据行');

  const dirty = parseCsv('\uFEFFa,b,a,,\r\n1,2,3,4,5\r\n');
  eq(dirty.headers, ['a', 'b', 'a(2)', '列4', '列5'], 'CSV BOM/CRLF/重复空表头归一');
  eq(
    csvToRecords(dirty),
    [{ a: '1', b: '2', 'a(2)': '3', 列4: '4', 列5: '5' }],
    'CSV 对象行按表头对齐且不丢列',
  );
  eq(parseCsv('a\nx"y').rows[0][0], 'x"y', 'CSV 字段内裸引号按字面保留');
  eq(parseCsv('\n\n'), { headers: [], rows: [] }, 'CSV 空内容');
  eq(serializeCsv([], [['1', '2']]), '1,2\n', 'CSV 无表头矩阵');

  const ragged = parseCsv('a,b\n1,2,3\n');
  eq(ragged.headers, ['a', 'b', '列3'], 'CSV 数据行多出的列补表头，不静默丢数据');
  eq(ragged.rows[0], ['1', '2', '3'], 'CSV 数据行按最大列宽对齐');

  const { pageExtractDataTool, PageExtractDataTool } = await import(
    '../../tools/browser/page-extract-tool'
  );
  const extractProps = pageExtractDataTool.openaiSchema.function.parameters.properties as Record<
    string,
    unknown
  >;
  for (const key of ['save', 'saveTo', 'format', 'previewRows', 'label']) {
    check(key in extractProps, `browser_extract_data 声明 ${key} 参数`);
  }

  // 参数误用必须在触碰页面前就被拒绝（错误可自助修复，且不产生副作用）
  const extract = new PageExtractDataTool();
  const rejects = async (args: Record<string, unknown>, label: string) => {
    const result = await extract.execute(args as never, { chatId: 'tools-test' });
    check(!result.success, label, result);
  };
  await rejects({ mode: 'table', fields: { title: 'h2' } }, 'fields 只允许 list 模式');
  await rejects({ mode: 'list', selector: '.x', attr: 'href' }, 'attr 只允许 selector 模式');
  await rejects({ mode: 'list' }, 'list 模式必须给 selector');
  await rejects({ mode: 'table', selector: '   ' }, 'selector 不接受空串');
  await rejects(
    { mode: 'list', selector: '.x', fields: { title: { selector: '' } } },
    'fields.selector 不接受空串',
  );
  await rejects({ mode: 'table', format: 'md' }, 'md 只能用于 saveTo 交付');
  await rejects({ mode: 'table', save: 'never', saveTo: 'outputs/x.csv' }, 'save=never 与 saveTo 冲突');
  await rejects({ mode: 'selector', selector: '.x', saveTo: 'docs/x.csv' }, 'saveTo 限制在 outputs/');
  await rejects({ mode: 'table', limit: 0 }, 'limit 必须 ≥1');
  await rejects({ mode: 'table', previewRows: 0 }, 'previewRows 必须 ≥1');

  const { BrowserObserveTool } = await import('../../tools/browser/observe');
  const observeProps = new BrowserObserveTool().openaiSchema.function.parameters
    .properties as Record<string, unknown>;
  for (const key of ['pageSize', 'hitsOnly', 'includeDetails']) {
    check(key in observeProps, `browser_observe 声明 ${key} 参数`);
  }
  check(
    ((observeProps.view as { enum?: string[] }).enum ?? []).includes('form'),
    'browser_observe 声明 form 视图',
  );

  // browser_interact 契约：set_files 已迁往 browser_upload（见 browser-upload.test），
  // 此处守住「移除后不得回潮」与「无引用 keys」的既有面
  const { browserInteractTool } = await import('../../tools/browser/interact');
  const interactParams = browserInteractTool.openaiSchema.function.parameters as any;
  const interactProps = interactParams.properties as Record<string, unknown>;
  check(
    !((interactProps.action as { enum?: string[] }).enum ?? []).includes('set_files'),
    'browser_interact action 枚举不再包含 set_files（已迁往 browser_upload）',
  );
  check(!('paths' in interactProps), 'browser_interact 不再声明 paths 参数');
  const branches = (interactParams.anyOf ?? []) as Array<{ properties?: Record<string, { enum?: string[] }>; required?: string[] }>;
  const keysBranch = branches.find(b => b.properties?.action?.enum?.[0] === 'keys');
  check(!!keysBranch && keysBranch.required?.includes('elementId') !== true, 'keys 允许省略 elementId（焦点/文档级派发）');
  check(!branches.some(b => b.properties?.action?.enum?.[0] === 'set_files'), 'browser_interact anyOf 无 set_files 分支');
  const fillBranch = branches.find(b => b.properties?.action?.enum?.[0] === 'fill');
  check(!!fillBranch && fillBranch.required?.includes('elementId') === true, 'fill 仍必填 elementId（无引用仅限 keys/scroll）');
}

// ==================== 汇总 ====================
await import('./wait-navigation.test');
await import('./history-bookmarks.test');
await import('./downloads-resources.test');
await import('./vision-gui.test');
await import('./script-injection.test');
await import('./frame-read.test');
await import('./frame-read-tools.test');
await import('./confirmation.test');
await import('./approval-reason.test');
await import('./vision-assistant.test');
await import('./skill-runtime-mode.test');
await import('./python-run-files.test');
await import('./python-dependency-contract.test');
await import('./workspace-defenses.test');
await import('./prompt-cache.test');
await import('./api-error-retry.test');
await import('./agent-i18n.test');
await import('./agent-image.test');
await import('./plan.test');
await import('./interact-options.test');
await import('./vision-context-e2e.test');
await import('./vision-capability-guard.test');
await import('./xlsx-dataref.test');
await import('./document-tool.test');
await import('./document-e2e.test');
await import('./crawl-and-deadline.test');
await import('./file-util.test');
await import('./tool-execution-engine.test');
await import('./tool-execution-contract.test');
await import('./limits-contract.test');
await import('./protocol-continuity.test');
await import('./window-binding.test');
await import('./window-closure-engine.test');
await import('./model-payload.test');


console.log(`\n[tools] 通过 ${passed} 项，失败 ${failures.length} 项`);
if (failures.length > 0) {
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
