/**
 * 下载阶段判定（纯函数，不依赖 chrome / DOM，可单测）
 *
 * 背景：Chrome 设置里的「下载前询问每个文件的保存位置」会让浏览器在
 * **目标路径确定之前**挂起下载——此刻浏览器弹出的是系统级的「另存为」
 * 对话框（Windows 上就是文件资源管理器）。扩展侧看不见这个对话框，
 * 只能从下载条目的可观测字段反推。
 *
 * Chromium 的 DownloadItem 给了两条关键语义
 * （components/download/public/common/download_item.h 的 GetTargetFilePath() 注释）：
 *   - 目标路径「May be empty if the target path hasn't yet been determined」——
 *     扩展 API 的 `filename` 字段正是由 GetTargetFilePath() 映射而来
 *     （downloads_api.cc 的 DownloadItemToJSON），所以 **路径未定 ⇒ filename 为空**；
 *   - 目标确定发生在弹窗之后（DownloadTargetDeterminer 的
 *     STATE_PROMPT_USER_FOR_DOWNLOAD_PATH 先于 STATE_DETERMINE_LOCAL_PATH），
 *     所以弹窗期间路径一直是空的。
 *
 * 因此判定「疑似在等用户选保存位置」用两条信号合取：
 *   1. 路径尚未确定（filename 为空）——弹窗的直接证据；
 *   2. 持续足够久——把「刚创建、路径还没定」的瞬时窗口排除掉。
 *
 * 判定刻意**保守**：路径已确定但迟迟没有字节（源站慢 / 大文件首字节迟）
 * **不**判为等用户，只落到中性的 stalled_no_progress——那条路径上打扰用户
 * 是纯粹的误报。宁可漏报也不误报：漏报的代价是模型多等一轮 status，
 * 误报的代价是用户在没弹窗时被打扰、并可能误以为下载坏了。
 *
 * 命中只是**上报**，绝不改变下载本身：不取消、不暂停、不改路径、不重试。
 * 任务仍由浏览器继续；插件侧的后台对账（download-import 的 alarm 轮询）
 * 照常把完成的文件导入会话工作区——用户在浏览器里选完路径，文件仍会进来。
 */

/** 判定「疑似在等用户选保存位置」的持续时长阈值（毫秒）。 */
export const SAVE_LOCATION_STALL_MS = 30_000;

/**
 * 下载在插件侧观察到的**合并阶段**。
 *
 * 它把浏览器侧状态（downloadState）与工作区侧状态（workspaceStatus）
 * 收敛成一个值，回答「这个下载现在到哪一步了」。既有 code 字段保持原样
 * （精确诊断口径不变），stage 是与之并行的粗粒度阶段视图。
 */
export type DownloadStage =
  /** 浏览器尚未确定保存位置且持续够久：疑似「另存为」窗口在等用户 */
  | 'awaiting_user_save_location'
  /** 路径已确定但长时间没有字节：可能源站慢，也可能浏览器在等安全确认 */
  | 'stalled_no_progress'
  /** 传输中 */
  | 'downloading'
  /** 浏览器报告暂停 */
  | 'paused'
  /** 浏览器侧传输完成，工作区导入待处理 */
  | 'importing'
  /** 已导入会话工作区 */
  | 'imported'
  /** 需要用户授权访问本机文件才能导入 */
  | 'blocked_permission'
  /** 超出导入上限，已跳过 */
  | 'skipped_too_large'
  /** 导入失败 */
  | 'import_failed'
  /** 浏览器侧中断（用户取消 / 失败） */
  | 'interrupted'
  /** 浏览器条目已不可查 */
  | 'unknown';

/** 阶段判定所需的事实（全部来自 chrome.downloads 条目与工作区状态）。 */
export interface DownloadStageInput {
  /** 浏览器侧状态 */
  downloadState: 'in_progress' | 'complete' | 'interrupted' | 'missing';
  /** 工作区导入状态 */
  workspaceStatus: string;
  /** 浏览器报告的暂停标记 */
  paused?: boolean;
  /** 浏览器是否已确定目标保存路径（false = 尚未确定） */
  targetPathResolved?: boolean;
  /** 路径尚未确定的持续时长（毫秒）；路径已确定时为 0 */
  targetPathPendingMs?: number;
  /** 零字节停滞时长（毫秒）；有进展时为 0 */
  stalledMs?: number;
}

/**
 * 判定下载当前处于哪个阶段。
 *
 * 判定顺序即优先级：浏览器侧终态（条目查不到 / 中断）先于工作区终态
 * （中断时工作区状态也是 unavailable，不能被当成导入失败），再看工作区结果
 * （已导入 / 失败 / 权限 / 超限）；传输中时先看暂停，最后才看「等用户选保存
 * 位置」——只有它会给出可执行的下一步（请用户协助）。
 */
export function resolveDownloadStage(input: DownloadStageInput): DownloadStage {
  const workspaceStatus = input.workspaceStatus;

  if (input.downloadState === 'missing') return 'unknown';
  if (input.downloadState === 'interrupted') return 'interrupted';

  if (workspaceStatus === 'imported') return 'imported';
  if (workspaceStatus === 'failed') return 'import_failed';
  if (workspaceStatus === 'permission_required') return 'blocked_permission';
  if (workspaceStatus === 'too_large') return 'skipped_too_large';
  // unavailable：条目在、但本机文件缺失或路径不可用 → 导入失败。
  if (workspaceStatus === 'unavailable') return 'import_failed';

  if (input.downloadState === 'complete') return 'importing';

  // 进行中
  if (input.paused) return 'paused';
  if (input.targetPathResolved === false &&
      (input.targetPathPendingMs ?? 0) >= SAVE_LOCATION_STALL_MS) {
    return 'awaiting_user_save_location';
  }
  if ((input.stalledMs ?? 0) >= SAVE_LOCATION_STALL_MS) return 'stalled_no_progress';
  return 'downloading';
}

/**
 * 判断一个下载是否正处在「浏览器在等用户选保存位置」的**前兆**状态。
 *
 * 前兆 = 传输中 + 路径尚未确定 + 还没到阈值。此时浏览器多半正卡在系统级的
 * 「另存为」窗口上，但**不据此打扰用户**，只用来把 status 的等待窗口延到
 * 阈值那一刻，好让一次调用就能给出结论。
 */
export function isWaitingForSaveLocation(input: {
  downloadState: string;
  workspaceStatus: string;
  paused?: boolean;
  targetPathResolved?: boolean;
  targetPathPendingMs?: number;
}): boolean {
  if (input.downloadState !== 'in_progress') return false;
  if (input.workspaceStatus !== 'waiting') return false;
  if (input.paused) return false;
  if (input.targetPathResolved !== false) return false;
  return (input.targetPathPendingMs ?? 0) < SAVE_LOCATION_STALL_MS;
}

/** 一次「请用户协助」的问答内容，供 interact 直接使用。 */
export interface UserActionPrompt {
  question: string;
  context: string;
  options: { label: string; description?: string }[];
}

/**
 * 「请用户协助」的固定话术（单一事实源）。
 *
 * 选项遵循 interact 的推荐项契约：唯一推荐项排在首位，且推荐理由写在
 * description 开头（见 interact-prompt.ts 的 RECOMMENDED_OPTION_RULE）。
 * 这里给的是**已完成选择**与**没看到弹窗**两条——两条都真实存在，且都不
 * 要求用户做额外授权；「取消下载」交给用户在自定义答复里写。
 */
export const SAVE_LOCATION_USER_PROMPT: UserActionPrompt = {
  question: '浏览器正在等待你选择这个文件的保存位置。请确认一下当前情况：',
  context:
    '浏览器已建立下载条目但还没有确定保存路径、且长时间没有进展：' +
    '通常是浏览器弹出了「另存为」窗口（Windows 上就是文件资源管理器）在等用户选位置。' +
    '那是系统级窗口，插件无法代为操作，只能由你在浏览器里完成选择；' +
    '完成后下载会自行继续，插件会继续观察并把文件导入本次会话的工作区。',
  options: [
    {
      label: '已在浏览器里选好保存位置',
      description: '（推荐：选完下载会自行继续，插件会接着等待并把文件导入工作区）',
    },
    {
      label: '没有看到任何保存位置窗口',
      description: '如果浏览器没有弹窗，可能是站点自己画的保存控件，请先在页面里找一找',
    },
  ],
};

/**
 * 给模型的求助指令（单一事实源）。
 *
 * 只在「疑似浏览器在等用户选保存位置」时使用。要求模型：
 *   - 用 interact 问**一次**（同一问题不重复问）；
 *   - 用户答复后继续用同一 downloadId 查 status，**不要重复点击下载按钮**。
 */
export const SAVE_LOCATION_ASK_ACTION =
  '用 interact 询问用户一次（question / context / options 直接用返回的 userPrompt，' +
  '不要改写选项文案与顺序）：浏览器是否弹出了需要选择保存位置的窗口。' +
  '用户答复后用同一 downloadId 继续查 status；不要再次点击下载按钮，也不要重复询问同一问题。';

/**
 * 已经问过一次之后的说明（单一事实源）。
 *
 * 插件侧对同一个下载任务只求助一次；再次命中同一状态时用它替换
 * SAVE_LOCATION_ASK_ACTION，避免模型反复弹窗骚扰用户。
 */
export const SAVE_LOCATION_ALREADY_ASKED_ACTION =
  '本任务此前已经就该「等待选择保存位置」询问过用户一次，不要重复弹窗询问；' +
  '继续用同一 downloadId 查 status，用户答复后按答复处理。';
