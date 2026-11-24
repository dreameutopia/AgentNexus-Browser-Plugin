/**
 * 富组件模块出口（统一信封 + 能力注册表 + 提示词 + 派生 + 同步构建器）
 *
 * 外部依赖方向（无环）：
 *   registry（纯能力数据） ← rich-output-prompt（教学文案）← item-list-icons（图标名清单）
 *   registry ← envelope ← derive-chart / component-blocks（stat / table / timeline / tree / insight / bars）
 *   item-list-icons ← item-list（steps / cards）← component-blocks（复用保存按钮，不反向依赖）
 *   item-list-icons ← flow-diagram（flow）← component-blocks（同上）
 *   markdown-renderer / chart-renderer / runtime-builder → 本出口
 */

export {
  COMPONENT_FENCE_LANG,
  RICH_COMPONENTS,
  ENVELOPE_COMPONENT_TYPES,
  findRichComponentByFenceLang,
  type RichComponentId,
  type RichComponentSpec,
  type RichComponentForm,
} from './registry';

export { buildRichOutputSystemPrompt } from './rich-output-prompt';

export {
  parseRichEnvelope,
  coerceNumber,
  type NormalizedEnvelope,
  type RichCell,
  type RichEnvelopeType,
  type EnvelopeParseResult,
} from './envelope';

export { deriveChartOption, type ChartKind, type DeriveChartResult } from './derive-chart';

export { buildEnvelopeComponentBlock, buildDiffBlock } from './component-blocks';

export {
  buildSaveButton,
  buildComponentSaveAction,
  buildComponentSaveActionInline,
} from './component-actions';

export {
  buildItemListBlock,
  parseItemList,
  type ItemListLayout,
  type ItemListOptions,
  type ItemListBuildDeps,
  type ParsedItem,
  type ParsedItemList,
} from './item-list';

export {
  ITEM_ICON_NAMES,
  ITEM_TONES,
  resolveItemIcon,
  resolveItemTone,
  type ItemTone,
} from './item-list-icons';

export {
  buildFlowBlock,
  parseFlow,
  type FlowBuildDeps,
  type FlowCell,
  type FlowNode,
  type FlowNodeVariant,
  type FlowRow,
  type ParsedFlow,
} from './flow-diagram';
