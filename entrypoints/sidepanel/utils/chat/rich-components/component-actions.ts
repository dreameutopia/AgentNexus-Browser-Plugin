/**
 * 富组件的「保存」按钮标记（悬浮标形态）
 *
 * ==================== 为什么单独成模块 ====================
 *
 * 三种用法都要同一份按钮标记，但**容器形态不同**：
 *   - 悬浮标（sync 组件：stat / bars / table / timeline / tree / insight /
 *     steps / cards / flow）：按钮覆盖在容器右上角，不独占一行；
 *   - 行内（diff 块的头部条）：与「代码变更」标签同一行。
 * 两者共用按钮本体，只有外层容器类不同——所以按钮本体与两个容器构造函数
 * 都放在这里，各处不再各抄一遍标记。
 *
 * ==================== 按钮图标与「已保存」反馈 ====================
 *
 * 按钮里有一个内联 SVG 图标 + 一个文字标签（.component-save-label）。保存
 * 反馈会把文字换成「已保存」（component-image-save.ts），那是**改标签文字**，
 * 不是改整个按钮的 textContent——否则图标会被一起抹掉。
 *
 * 信任边界：图标是宿主写死的静态 SVG 片段（描边取 currentColor），模型内容
 * 与用户内容都不进入图标位置；标签文字来自 i18n 目录（转义后写入）。
 */

import { escapeHtml } from '../html-escape';
import { t } from '@/utils/i18n/core';

/** 保存按钮图标（Lucide「下载到托盘」轮廓，描边取 currentColor） */
const SAVE_ICON_SVG =
  '<svg class="component-save-icon" viewBox="0 0 24 24" width="12" height="12" fill="none"' +
  ' stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"' +
  ' aria-hidden="true" focusable="false">' +
  '<path d="M12 15V3"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/>' +
  '</svg>';

/**
 * 保存按钮本体（图标 + 文字标签）。
 * 事件委托（component-image-save.ts）按 .component-save-btn 找按钮，
 * 反馈时只改 .component-save-label 的文字。
 */
export function buildSaveButton(): string {
  const idle = escapeHtml(t('sidepanel.chat.saveImageLabel'));
  const done = escapeHtml(t('sidepanel.chat.saveImageDoneLabel'));
  return (
    `<button type="button" class="code-copy-btn component-save-btn"` +
    ` data-save-idle-label="${idle}" data-save-done-label="${done}">` +
    SAVE_ICON_SVG +
    `<span class="component-save-label">${idle}</span>` +
    `</button>`
  );
}

/**
 * 悬浮标容器：按钮覆盖在组件容器右上角（样式见 chat-message-list.css 的
 * .component-block-actions--float），悬停 / 聚焦时显现，不占行高。
 */
export function buildComponentSaveAction(): string {
  return `<div class="component-block-actions component-block-actions--float">${buildSaveButton()}</div>`;
}

/** 行内容器：与所在头部条同一行（diff 块） */
export function buildComponentSaveActionInline(): string {
  return `<div class="component-block-actions">${buildSaveButton()}</div>`;
}
