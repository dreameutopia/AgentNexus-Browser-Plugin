/**
 * browser_upload 工具契约（工具 ID + 系统提示词分区）。
 *
 * 契约与提示词同处一文件的原因：两者必须同步演进——提示词描述的能力面若与
 * 工具实际实现的 action 面漂移，模型会按提示词调用不存在的 action（仓库对此
 * 有明确约定：工具描述与实现必须完全对应，不得有歧义或不支持的引导）。
 *
 * 这里只写「模型必须知道、且工具描述里放不下的行为纪律」；参数矩阵、outcome
 * 取值与错误码以工具 schema 的描述为准，不在提示词里复述第二遍。
 */

/** 工具 ID（默认注入的核心工具，无条件在场）。 */
export const BROWSER_UPLOAD_TOOL_ID = 'browser_upload';

/**
 * 网页文件上传工具的系统提示词分区。
 *
 * 存在理由：上传能力此前散在三处且都不可靠——file_uploader（依赖后端取文件，
 * 早删）、browser_interact 的 set_files（8MB 上限、只认 file input、与观察通道
 * 脱节）、file_upload_getter（返回 CSS 选择器，与 elementId 凭证不兼容）。
 * 本分区把「感知 → 凭证 → 装载 → 页面回显确认」固化为两步规程，并写明装载
 * 的三条分流语义与 outcome 的真实含义——模型必须知道「装载成功 ≠ 业务接收」，
 * 否则会把没传上去的文件当成已提交。
 */
export const BROWSER_UPLOAD_SYSTEM_PROMPT_SECTION = `<browser-upload>
网页文件上传统一走 browser_upload（默认注入，两步完成）：

1. **感知** browser_upload(action="scan")：一键盘点当前页所有上传面（含隐藏 file input、拖拽区、选择文件按钮，跨全部可注入 frame），每处上传面一行，返回 elementId + frame 凭证。分页规则与 browser_observe 相同：结果冻结为 snapshotId，续读传返回的 nextPage；页面变化或执行过动作后丢弃 snapshotId、从 page=1 重采。标「禁用」的控件不能装载，先完成页面的前置步骤。
2. **交互** browser_upload(action="set_files", elementId, paths=[工作区相对路径], description=...)：把会话工作区文件（如 inputs/简历.pdf；单次 1-5 个）装进 scan 返回的目标。通路由工具按目标形态自动选择，不需要模型指定：
   - 目标是 file input（或含 input 的壳）→ 直接装载并回读 input.files（outcome=files_set）；
   - 目标是按钮 / 可点击壳且暂无 input → 先真实点击让控件创建 input（系统文件选择器已被拦截，不会弹出），再装载；
   - 纯拖拽区 → 派发携带文件的拖放序列（outcome=files_dropped，只表示事件已派发）。
   **装载成功 ≠ 业务接收**：是否真的传上去以页面回显为准（文件名/进度/缩略图），set_files 之后必须观察确认再进行下一步（如提交表单）。

失败处置：INDUCE_INCONCLUSIVE / AMBIGUOUS_TARGET 表示点击后页面没有出现可唯一认领的控件（可能打开了上传面板或菜单）——重新 scan，对新的凭证调用，不要对同一凭证重复点击；outcome=unknown 表示动作已发出但未确认，先观察现状再决定。凭证失效（STALE_ELEMENT）时重新 scan 取新凭证，不要重用旧引用；browser_interact 没有 set_files。

大小与隐私：传输无上限（受会话工作区单文件 128MB 存储上限约束）。原生通路会把文件临时写入浏览器下载目录（装载后立即删除）；文件含简历/证件等隐私内容时按 confirm 审批规则处理，confirm 为 true 时文件只在内存中传递、不落盘。
</browser-upload>`;
