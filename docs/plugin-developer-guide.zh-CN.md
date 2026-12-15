# 插件开发与维护指南（Plugin API 1.3）

## 快速开始

在宿主仓库安装依赖后，使用 Node.js 24 运行：

```powershell
npm run plugin:sdk -- init D:\plugins\web-research
npm run plugin:sdk -- pack D:\plugins\web-research --key D:\plugins\web-research.publisher-key.json
npm run plugin:sdk -- validate D:\plugins\web-research-1.0.0.anplugin
```

`init` 生成可用的工具 + Skill + 智能体示例，并将 Ed25519 私钥写在插件目录之外。不要提交私钥；离线备份它，后续版本必须使用同一发布者密钥。文件和输出已存在时 CLI 拒绝覆盖。

打开管理中心 → 插件，导入 `.anplugin`。检查发布者、权限、工具定义和智能体指令，确认后安装。工具会出现在任意自定义智能体编辑器的「外部插件工具」容器；Skill 和插件智能体也会立即进入各自目录。插件原件只读，避免更新覆盖用户手工修改；自定义智能体可以自由组合系统工具与插件资源。

升级时提高 plugin.json 的 SemVer，用同一密钥重新打包。文件导入、GitHub 在线安装和更新共享相同身份、签名、兼容性和内容校验。安装成功前不会发布一半资源。

## 规范包布局（Plugin API 1.2 强制）

1.2 起不再接受“入口路径随便放”的包。根目录只允许下列条目，未声明的文件或目录会以 `UNEXPECTED_PACKAGE_FILE` 拒绝整包。这是破坏性布局升级：旧包需用新版 CLI 重新打包并重新导入；已安装的 1.1 包在升级后的首次启动会被隔离（`INCOMPATIBLE_HOST`），插件中心操作日志会给出精确原因，卸载或重新导入 1.2 包后恢复。

```text
plugin.json                     # 必须
integrity.json                  # CLI 生成
signature.json                  # CLI 生成
README.md / LICENSE / LICENSE.md
assets/**                       # 可选静态资源（图标等）
tools/<tool-id>.json            # 与 contributes.tools 一一对应
skills/<skill-id>/SKILL.md      # 与 contributes.skills 一一对应
skills/<skill-id>/**            # references / assets / scripts 等资源
agents/<agent-id>.json          # 与 contributes.agents 一一对应
```

- 入口路径必须逐字等于上述规范路径（`tools/search.json`，不能是 `src/search.json` 或 `tools/nested/search.json`）。
- 同一个插件内，tools、skills、agents 共享同一个 local ID 命名空间；任意两类出现同名 ID 都会以 `DUPLICATE_CONTRIBUTION` 拒绝。这保证 `pluginKey/local-id` 形式的 ref 永远无歧义。
- `tools/`、`agents/` 下不得出现未声明文件；`skills/` 下的所有文件必须位于某个已声明技能目录内。
- Skill 资源可以是 UTF-8 文本或二进制（图片、字体等）；二进制通过 `resourceBytes` 提供，不进入提示词正文。
- 插件智能体支持 name、description、system、tools、skills、category、tags、avatar、capabilities.richComponents。avatar 只接受 emoji 或 `https:` / `data:image` 图片；包内相对路径不会被宿主解析。

编辑器 Schema 已生成在 `docs/plugin-schemas/{plugin,tool,agent}-v1.json`。例如开发时将 `$schema` 指向本地 schema 文件；打包前可删除开发路径。`npm run plugin:sdk -- schemas <目录>` 可重新生成，运行时仍以共享 Zod 契约为准。Schema 中 SemVer 字符串的语义约束由 CLI 验证。

包限制：压缩 10 MiB、解压 30 MiB、500 文件、单文件 5 MiB、目录深度 12。路径仅允许 ASCII 字母、数字、`_ . - /`，禁止绝对路径、反斜杠、重复/大小写重名和符号链接。为了限制扩展消息和内存开销，安装目录的 JSON 快照总大小上限为 24 MiB；超限会拒绝安装并保留原状态。插件备份分区的 Base64 总量上限为 32 MiB，过大时需逐个导出原安装包。

## 稳定身份

```text
publisherId = ed25519:<原始公钥的无填充小写 base32，52 字符>
pluginKey   = publisherId/pluginId
toolRef     = pluginKey/tool-local-id
skillRef    = pluginKey/skill-local-name
agentRef    = pluginKey/agent-local-id
```

ID 永不使用显示名称或版本号。同一发布者不可为两个不同产品复用相同 pluginId；不同发布者可用同名 pluginId。一个插件内的 local ID 在 tools、skills、agents 三类之间也必须唯一。

在包内工具/技能引用中，只允许两种写法：

- `./search`：本插件贡献；
- `builtin/read_website`：在 manifest 的 capabilities.hostTools 中声明的公开宿主能力。

插件智能体的 `tools` 可引用本插件工具或已声明宿主工具；其 `skills` **只能**引用本插件 Skill。完整跨插件 ref（`ed25519:...`）即使声明了 dependencies 也会以 `CROSS_PLUGIN_REFERENCE` 拒绝；Skill 的 `allowed-tools` 与提示词中的 `{{tool:...}}` 同一边界。包内相对引用只供作者书写，保存到运行目录的是完整 ref。

提示词中使用 `{{tool:search}}` 或 `{{tool:builtin/read_website}}`；这是受限引用标记，不支持模板表达式。Skill 的标准 `name` 不加命名空间，关联和加载使用 skillRef。模型接口中的短函数名是请求级映射，不是插件的真实身份；不要硬编码 `anp_0` 等传输名。

## Manifest 的主要字段

| 字段                              | 含义                                                         |
| --------------------------------- | ------------------------------------------------------------ |
| manifestVersion                   | 当前必须是 1                                                 |
| publisher.id/displayName          | 可验证公钥身份 / 展示名称                                    |
| id/displayName/version            | 不变本地 ID / 展示名称 / 不含 build metadata 的 SemVer       |
| engines.agentnexus                | 宿主产品兼容版本范围，当前产品版本见 package.json            |
| engines.pluginApi                 | 插件公共 API 范围，当前为 `^1.3.0`                          |
| capabilities.hostTools            | 明确申请的公开宿主工具，所有 builtin 引用须在此声明          |
| capabilities.network              | 明确申请的 HTTPS origin，不含 path，不支持 localhost/私有 IP |
| capabilities.secretSlots          | 宿主管理的按插件隔离的凭据槽名称，包内不得包含实际秘密       |
| contributes                       | 各类贡献的本地 ID 与包内入口文件路径                         |
| dependencies                      | 以完整 pluginKey 为键的 SemVer 范围（仅表达安装期版本约束）   |

未知顶层字段报错。v1 不支持任意 JS/脚本、激活/卸载钩子、任意 HTTP 模板、工作流表达式/分支/循环和直接操作 chrome.*。新增贡献类型须随宿主版本发布校验器和处理器；第三方不能提交可执行的扩展点实现。

### 插件 API 1.3 新增

- `host-workflow` 执行器：插件只能按顺序编排**公开宿主工具**，参数在签名包内固定，值可以是受限占位符；没有插件代码执行。
- 三级审批 `approval: install | session | call`（缺省 `session`）。
- 页面型公开原语：`browser_extract_data`、`browser_page_ops`、`browser_page_http`、`browser_media_control`。
- 插件智能体核心工具收口：只有 `plan_tool` / `note_tool` / `file_util` / `skill_tool` 默认可用；页面型核心工具（`read_website`、`browser_navigation`、`js_run` 等）必须在 `capabilities.hostTools` 中显式声明，且 `js_run` 的 run/crawl 对插件默认不可用。

## 工具执行类型

### host-alias

```json
{
  "description": "读取当前网页正文作为调研证据。",
  "inputSchema": {
    "type": "object",
    "properties": {},
    "additionalProperties": false
  },
  "executor": {
    "type": "host-alias",
    "target": "builtin/read_website"
  }
}
```

公开宿主工具表位于 `utils/plugins/host-tools.ts` 的 `PUBLIC_HOST_TOOLS`，在验包、启动对账与运行时三层同时生效。当前包括：正文/页面信息/标签页列表、导航、历史与书签统一工具（`browser_history_bookmarks`）、结构化提取（`browser_extract_data`）、页面等待/滚动（`browser_page_ops`）、页面内有限 HTTP 链（`browser_page_http`）、媒体控制（`browser_media_control`）。宿主可在后续 API 版本扩大公开表，内部终止/控制工具不自动开放。

> 1.1.0 变更：书签与历史检索的公开入口由 `browser_search_bookmarks` / `browser_search_history` 合并为单一 `browser_history_bookmarks`（旧名已删除，声明旧 ref 的插件会被判为 HOST_TOOL_NOT_PUBLIC）。

页面型工具在插件上下文中统一按 manifest 的 `capabilities.network` 校验 origin：`read_website`、`browser_navigation`、`browser_extract_data`、`browser_page_ops(wait_element)`、`browser_page_http`、`browser_media_control` 只能作用于已声明的 HTTPS origin。`browser_page_ops` 对插件只开放 `wait_element`，`browser_navigation` 对插件禁用 `back`/`forward`。

### host-workflow

```json
{
  "description": "搜索并读取当前页的结构化条目。",
  "inputSchema": {
    "type": "object",
    "properties": { "query": { "type": "string", "maxLength": 300 } },
    "required": ["query"],
    "additionalProperties": false
  },
  "executor": {
    "type": "host-workflow",
    "steps": [
      {
        "id": "open",
        "tool": "builtin/browser_navigation",
        "args": { "action": "open", "url": "https://search.example.com?q={{args.query|urlencode}}", "waitForLoad": true }
      },
      { "id": "wait", "tool": "builtin/browser_page_ops", "args": { "action": "wait_element", "selector": ".result", "timeout": 15000 } },
      { "id": "extract", "tool": "builtin/browser_extract_data", "args": { "mode": "list", "selector": ".result", "limit": 20 } }
    ],
    "output": { "from": "extract" }
  }
}
```

规则（验包、启动对账与运行时同源）：

- 1–8 步，`id` 为小写 slug 且不得重复；每步 `tool` 必须属于 `PUBLIC_HOST_TOOLS` **且**已在 `capabilities.hostTools` 声明。
- `optional: true` 的步骤在遇到普通工具失败（例如等待元素超时、接口无数据）时记录 `ok=false` 并继续；`PLUGIN_ORIGIN_DENIED`、`CAPABILITY_REVOKED`、超时等硬失败仍会中止整条工作流。`output.from` 不能指向可选步骤。
- 占位符只有 `{{args.<字段>}}` 与 `{{steps.<前序步骤>.<data|tabId|ok|error>...}}`，可选 `|urlencode`；不支持表达式、函数、条件或循环。`{{args.x}}` 必须出现在工具 `inputSchema.properties` 中。
- 路径是点分形式，数字段按数组下标解析（如 `responses.0.data.aid`），不支持 `[0]` 写法。
- 前序步骤返回 `tabId` 时，后续标签页类工具自动继承，避免重复选择目标页；也可显式传 `tabId`。
- 预算：单步 15 秒 / 总 45 秒；单步参数 64 KiB、单步结果 64 KiB、总结果 1 MiB。任一步失败即返回 `WORKFLOW_STEP_FAILED` 并附带已完成步骤摘要。
- `output.from` 指定返回哪一步；`output.path` 相对该步 `data` 解析（不必写 `data.` 前缀）。

### 审批级别

| approval    | 行为                                         |
| ----------- | -------------------------------------------- |
| `install`   | 安装时已审查，调用不再逐次询问               |
| `session`   | 本会话首次调用需批准，之后按 `chatId + 插件 + digest + epoch` 放行（缺省） |
| `call`      | 每次调用都需批准                             |

插件更新、重装或回滚会改变 digest/epoch，旧的会话批准自动失效。插件不能通过 metadata 关闭审批。限制了传入参数的代理仍调用原宿主实现。

### mcp（Streamable HTTP）

```json
{
  "description": "检索团队知识库。",
  "inputSchema": {
    "type": "object",
    "properties": { "query": { "type": "string", "maxLength": 1000 } },
    "required": ["query"],
    "additionalProperties": false
  },
  "executor": {
    "type": "mcp",
    "url": "https://mcp.example.com/mcp",
    "remoteName": "search",
    "secretSlot": "service-token"
  }
}
```

在 manifest 申请 `network: ["https://mcp.example.com"]` 和 `secretSlots: ["service-token"]`。安装后在插件卡片配置 token；宿主仅向该插件该 origin 发送 Bearer token，不跟随 MCP 重定向，不发送 Cookie。无凭据服务可省略 secretSlot。

v1 支持公开服务和手工配置 Bearer token；遇到 OAuth-only 服务会返回明确认证错误，不伪装连接成功，也不自动打开认证跳转。远端工具使用标准 MCP SDK 实现；不得将 OAuth token 直接写入包。

每次调用先执行 initialize / tools/list，核对 remoteName、完整 inputSchema 和 outputSchema，再 tools/call。工具新出现、名称不存在或 Schema 漂移不会自动授权；需作者发布新版本并让用户审核。每插件并发上限 4，总调用截止 60 秒、请求参数 128 KiB、单响应 1 MiB。副作用调用不自动重试。

JSON Schema 是无需 eval 的有界解释器，当前支持 type、properties、required、additionalProperties 布尔值、items、enum、const、anyOf/oneOf/allOf、minimum/maximum、minLength/maxLength、minItems/maxItems，以及 title/description/default 注解。根为 object。暂不支持 `$ref`、pattern/format 和其他关键字；会在打包时明确拒绝。Schema 限制 32 KiB、12 层、500 节点，分支最多 8 项。不要向宿主发送远端任意 Schema 要求其生成代码。

## 更新、禁用与回滚

- pluginKey 相同、签名有效、更高兼容版本才可常规更新；同版本不同包字节摘要拒绝。CLI 固定 ZIP 条目排序、时间戳与压缩设置，便于重复打包验证。
- 发布附件创建后应在离线分发、在线下载间复用同一文件，避免重新压缩造成同版本内容冲突。
- 升级保持插件原有启停状态。所有更新经过完整预览，不静默扩权。
- 当前实现采取保守策略：更新使旧执行绑定失效，使用旧版本的运行会中止/返回版本变化错误；不会在运行中切换到新工具实现。重新发起运行即可使用新版本。
- 禁用立即撤权并尝试中止进行中调用；取消不能撤销已发生的服务端/浏览器副作用。失效引用保留在用户配置中，不绑定同名替代物。
- 历史版本按钮仅允许恢复本机保存过的可信发布，重新验签并检查兼容性；卸载会删除该插件的本地发布历史和凭据。
- 扩展完整备份包含当前安装包，不含凭据；恢复后插件保持禁用，用户重新启用。旧备份没有 plugins 分区时不会清空本机插件。

## 首次导入与启动时序

首次导入严格分为两段，任何一段都不会留下“导入了一半”的状态：

1. `preview`：解包限额 → 路径安全 → integrity → Ed25519 → manifest Schema → 规范布局 → 全类型 ID 唯一 → 引用边界 → 宿主兼容 → MCP/宿主能力声明 → 目录可应用性预验证；该阶段无任何持久化副作用。
2. `install`：用户确认摘要与来源后，以 CAS generation 提交 release 归档与安装状态；提交前再次验证目录结构；提交后应用目录并广播 generation。同一包重复导入按 digest 幂等，不会重复注册工具。

浏览器每次启动（或后台 worker 被回收后重启）的插件流程：

1. 后台同步注册协议监听器，页面不会因为 worker 冷启动而连不上宿主；
2. 打开 IndexedDB（v1 → v2 原地升级，新增操作日志 store）；
3. 执行启动对账：去重、兼容性、ref 归属、release 完整性；坏包隔离、其余包照常加载；
4. 原子应用目录并 reconcile 执行网关，随后 `ready`；
5. 页面请求快照并本地应用；失败时保留上次快照，不阻断会话；
6. 再次启动不会重复导入，已安装工具从持久化且复核过的快照重建。

## 操作日志、启动对账与故障隔离

插件中心新增「操作日志」标签页，数据持久化在 IndexedDB，保留最近 1000 条：

- 记录导入校验、安装、更新、启用、禁用、卸载、回滚、备份恢复、备份回滚、更新检查与启动对账；
- 每条包含动作、状态、插件 key/名称、前后版本、来源、包摘要、generation、耗时；
- 失败项额外包含阶段（下载/解包/包结构/签名/清单/兼容/Schema/引用/依赖/提交/应用/运行）、稳定错误码和原始 detail，例如 `INCOMPATIBLE_HOST: host 0.0.1 not in ">=0.0.1 <1.0.0" or pluginApi 1.2.0 not in "^1.1.0"`；
- 支持按插件、动作、状态筛选和一键清空；日志写入失败不会反向影响插件操作。

启动时后台宿主会先对已安装记录做一次对账：

1. 去重重复 `pluginKey`，跳过非对象记录；
2. 逐包复核 manifest 身份、安装摘要、宿主与 pluginApi 兼容性、贡献 ref 归属与全类型唯一；
3. 复核对应 release 归档仍然存在且摘要一致；
4. 任何单包失败只把该包标记为 `quarantined` 并写入日志，其余插件照常加载；隔离包不注册工具/Skill/智能体，但保留记录供诊断和卸载；
5. 宿主升级或重新恢复兼容后，对账会自动解除隔离；
6. 目录应用失败时先隔离全部包、保留管理页可用，再写日志；插件子系统故障不会阻断普通对话装配。

## GitHub 发布与发现

1. 在仓库添加 `agentnexus-plugin` topic，使其可被社区搜索发现。
2. 在默认分支保留源码、README 和许可证；manifest version 与 Release tag `vX.Y.Z` 一致。
3. Release 中只上传一个 `.anplugin` 附件；客户端使用 GitHub asset digest 与包签名双重验证。
4. 建议开启 Immutable Releases：先创建 draft、上传附件，再发布。
5. 用户可搜索仓库，或粘贴 GitHub 仓库 URL 检查和安装。更新源记录 repository 数字 ID；重建同名仓库不能接管更新。
6. 离线导入的插件也可通过同身份 GitHub 包更新；同一包首次在线安装可显式绑定来源。已有来源不会被包内 repository 字符串更改。

可复制 `docs/plugin-release-workflow.yml` 到第三方插件仓库的 `.github/workflows/release.yml`。配置 SDK 仓库与固定提交、签名私钥 secret、受保护 release 环境后使用；此文件不会在当前宿主仓库自动执行。Actions 按已核对的完整提交固定：[checkout](https://github.com/actions/checkout/commit/3d3c42e5aac5ba805825da76410c181273ba90b1)、[setup-node](https://github.com/actions/setup-node/commit/949feb2413d6458794dcd2491c4babbbce0c15c1)。维护者应按依赖更新流程复核新版本。

## 官方目录与市场

在线市场由官方签名目录驱动：目录托管在官方 `AgentNexus-Browser-Plugin-Registry` 仓库的 GitHub Pages（`catalog.json`），目录 URL 与 Ed25519 目录公钥**内置在扩展构建里**（`utils/plugins/official-catalog.ts`），用户在插件中心搜索、安装、更新全程不接触任何密钥——签名验证、防重放（递增序号）、有效期检查全部在后台静默完成。

- 发现页默认按关键词本地筛选官方目录条目；「搜索 GitHub 社区」按钮扩展到社区搜索（结果明确标注未审核）。
- 打开插件中心自动检查已安装插件的更新（后台 6 小时节流、逐项容错、GitHub 限流即中止），发现新版本仅提示「可更新 vX.Y.Z」，安装仍走审查确认。
- 自托管目录场景：插件中心「自定义目录源（高级）」可填入 HTTPS 目录地址与独立可信渠道取得的目录公钥 Base64，验证规则与官方目录完全一致。

未签名目录结构：

```json
{
  "version": 1,
  "sequence": 1,
  "expiresAt": "2027-01-01T00:00:00.000Z",
  "plugins": [
    {
      "key": "ed25519:<52字符公钥>/web-research",
      "name": "网页调研",
      "description": "根据网页信息生成有引用的回答。",
      "repository": "https://github.com/example/web-research",
      "version": "1.0.0",
      "digest": "<安装包的64字符SHA-256>"
    }
  ]
}
```

使用独立目录签名密钥：

```powershell
npm run plugin:sdk -- catalog-sign unsigned-catalog.json --key catalog-private-jwk.json --out catalog.json
```

目录登记流程：向官方 `AgentNexus-Browser-Plugin-Registry` 仓库提交 PR，在 `plugins/` 下新增登记条目（字段与上表 `plugins[]` 单条一致）；CI 校验字段格式、核对对应 GitHub Release 资产存在且摘要一致、下载验签并比对插件身份后，以递增序号重建签名目录并发布到 Pages。目录签名与插件作者签名职责不同；目录公钥不从目录自身取得，轮换目录密钥需随扩展版本分发新公钥（与发布者密钥丢失同规则：不可用旧身份接管）。

目录撤销名单、发布者子密钥轮换、OAuth 服务授权和第三方 UI 贡献是后续独立 API 扩展，不默认放权；社区项明确显示未审核，不宣称 GitHub 账号已经过官方认证。

## 模块维护与验证

- `utils/plugins`：版本化契约、严格解析、包验证、Schema、仓库事务、依赖、生命周期服务、网络来源和客户端目录。领域验证与 Vue/Chrome 消息解耦。
- `entrypoints/background/plugins`：唯一后台协议入口、来源校验、执行网关、MCP 与公开宿主工具。
- `entrypoints/hub/plugins`、`ExternalToolsPicker.vue`：管理及选择 UI；只消费快照和后台操作。
- `scripts/plugin-cli.mjs`：创建、打包、验签、Schema 生成和目录签名；共享宿主验证逻辑。
- 既有用户智能体的名称键保持兼容；插件贡献有独立的 ID 目录和精确引用查询，不加入裸名称兼容索引。

运行 `npm run test:plugins:ui` 可挂载真实 Vue 组件，验证文件导入、显式授权、来源版本展示、工具选择、操作日志、撤权后失效引用保留；测试自动生成自己的签名样例，不依赖手工准备。运行 `npm run test:plugins` 覆盖签名/篡改、规范布局、全类型 ID 唯一、智能体引用边界、启动隔离、操作日志、同名隔离、版本重发、CAS、更新撤权、依赖阻塞、MCP Schema 漂移、GitHub 摘要、目录重放、后台 sender 与备份恢复。现有 tools、skills、backup、channels、conversation-runtime、contract 套件继续执行。生产发布前还需在真实浏览器安装扩展验证 UI，并与实际部署的 GitHub 目录和 MCP 服务做端到端验证；Node 中的模拟测试不能替代这些外部环境检查。
