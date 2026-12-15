/**
 * 条目组图标库 —— ```steps / ```cards 条目首行「[图标名]」的解析与 SVG 产出
 *
 * ==================== 设计要点 ====================
 *
 *   - 单一事实源：本表的规范名同时驱动「宿主能画什么」与「提示词教什么」
 *     （rich-output-prompt.ts 直接拼 ITEM_ICON_NAMES）——教给模型的每个名字
 *     都必然可渲染，不会静默教出画不出来的图标；
 *   - 宽容输入 / 严格输出：模型写的图标 token 经「归一 → 别名 → 规范名」三级
 *     解析，认不出来一律回落中性圆点（不抛错、不丢条目）；产物里的 SVG 只
 *     来自本表的静态片段——模型字符串永不进入标记位置；
 *   - 色调（tone）是受控枚举：good / info / warn / bad / neutral，只落到
 *     data-tone 属性（CSS 按枚举着色），未显式指定时取图标自带的默认色调
 *     （只有状态语义的图标自带颜色，其余中性）。
 *
 * 图标来源：Lucide v0.577（ISC License）轮廓图标的内联 SVG 片段——24×24
 * 视窗、stroke=currentColor，颜色完全由宿主 CSS 决定。规范名与 Lucide
 * 图标名不同的条目（迁移 / 升级 Lucide 时对照）：
 *   check-circle→circle-check   x-circle→circle-x          warning→triangle-alert
 *   help→circle-question-mark   checklist→list-checks      key→key-round
 *   box→package                  chat→messages-square       bulb→lightbulb
 *   file→file-text               book→book-open             tool→wrench
 *   chart→chart-column           pin→map-pin                home→house
 *   note→pen-line                like→thumbs-up             learn→graduation-cap
 *
 * 别名（aliases）**不进提示词**：只为宽容解析存在（模型凭习惯写的同义词、
 * 拼写变体与常见 emoji），教给模型的只有规范名。
 */

/** 条目色调（受控枚举；CSS 按 data-tone 取值着色） */
export type ItemTone = 'good' | 'info' | 'warn' | 'bad' | 'neutral';

export const ITEM_TONES: readonly ItemTone[] = ['good', 'info', 'warn', 'bad', 'neutral'];

/** 图标表的一行：规范名 / 内联 SVG / 默认色调 / 兼容别名 */
type ItemIconRow = readonly [name: string, svg: string, tone?: ItemTone, aliases?: readonly string[]];

const ROWS: readonly ItemIconRow[] = [
  // —— 状态与结论（自带颜色：对勾绿 / 叉红 / 警示黄 / 提示蓝）——
  ['check', '<path d="M20 6 9 17l-5-5"/>', 'good', ['done', 'ok', 'success', 'pass', 'passed', 'complete', 'completed', 'finish', 'finished', 'yes', '✓', '✔', '✅', '☑']],
  ['check-circle', '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>', 'good', ['circle-check', 'checked', 'approved', 'verified', 'accepted']],
  ['x', '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', 'bad', ['times', 'close', 'cross', 'fail', 'failed', 'failure', 'wrong', 'incorrect', 'missing', '✗', '✘', '❌', '✖']],
  ['x-circle', '<circle cx="12" cy="12" r="10"/><path d="M15 9-6 6"/><path d="m9 9 6 6"/>', 'bad', ['circle-x', 'error', 'cancel', 'cancelled', 'canceled', 'rejected', 'deny', 'denied', 'invalid']],
  ['warning', '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>', 'warn', ['alert', 'warn', 'caution', 'danger', 'risk', 'problem', 'attention', '⚠', '❗', '‼']],
  ['info', '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>', 'info', ['information', 'notice', 'ℹ']],
  ['help', '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>', 'info', ['question', 'faq', 'unknown', '❓', '❔']],
  ['ban', '<circle cx="12" cy="12" r="10"/><path d="M4.929 4.929 19.07 19.071"/>', 'bad', ['stop', 'forbidden', 'blocked', 'prohibit', 'prohibited', 'disabled', 'unsupported', 'unavailable', 'skip', 'skipped', 'ignored', '⛔', '🚫']],
  ['star', '<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/>', 'neutral', ['favorite', 'favourite', 'featured', 'rating', '⭐', '🌟']],
  ['flag', '<path d="M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.333 2q2 0 3.067-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.528"/>', 'neutral', ['milestone', '🚩', '⚑']],
  ['clock', '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>', 'neutral', ['time', 'history', 'timer', 'wait', 'waiting', 'pending', 'scheduled', '⏰', '🕒', '⏱', '⏳']],
  ['checklist', '<path d="M13 5h8"/><path d="M13 12h8"/><path d="M13 19h8"/><path d="m3 17 2 2 4-4"/><path d="m3 7 2 2 4-4"/>', 'neutral', ['todo', 'task', 'tasks', 'list', 'check-list']],

  // —— 对象与概念（中性色）——
  ['shield', '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>', 'neutral', ['security', 'safe', 'guard', 'protection', 'protect', '🛡']],
  ['key', '<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>', 'neutral', ['password', 'token', 'secret', 'credential', 'credentials', 'api-key', 'apikey', '🔑']],
  ['box', '<path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/><path d="M12 22V12"/><polyline points="3.29 7 12 12 20.71 7"/><path d="m7.5 4.27 9 5.15"/>', 'neutral', ['package', 'parcel', '📦']],
  ['chat', '<path d="M16 10a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 14.286V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/><path d="M20 9a2 2 0 0 1 2 2v10.286a.71.71 0 0 1-1.212.502l-2.202-2.202A2 2 0 0 0 17.172 19H10a2 2 0 0 1-2-2v-1"/>', 'neutral', ['message', 'comment', 'bubble', 'feedback', '💬']],
  ['compass', '<circle cx="12" cy="12" r="10"/><path d="m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z"/>', 'neutral', ['direction', 'navigate', 'navigation', '🧭']],
  ['network', '<rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="9" y="2" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3"/><path d="M12 12V8"/>', 'neutral', ['graph', 'node', 'nodes', 'topology', 'connection', 'dependency', 'dependencies', 'hub']],
  ['target', '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>', 'neutral', ['goal', 'goals', 'aim', 'focus', '🎯']],
  ['users', '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><path d="M16 3.128a4 4 0 0 1 0 7.744"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><circle cx="9" cy="7" r="4"/>', 'neutral', ['people', 'team', 'group', '👥']],
  ['user', '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>', 'neutral', ['person', 'profile', 'account', 'member', '👤']],
  ['bulb', '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/>', 'neutral', ['idea', 'ideas', 'tip', 'tips', 'hint', 'hints', 'lightbulb', '💡']],
  ['rocket', '<path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/><path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09"/><path d="M9 12a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.4 22.4 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 .05 5 .05"/>', 'neutral', ['launch', 'deploy', '🚀']],
  ['lock', '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>', 'neutral', ['locked', 'private', 'privacy', '🔒']],
  ['code', '<path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/>', 'neutral', ['coding', 'developer', 'program', 'script', '💻']],
  ['terminal', '<path d="M12 19h8"/><path d="m4 17 6-6-6-6"/>', 'neutral', ['shell', 'command', 'cmd', 'console', 'cli', '⌨']],
  ['file', '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M14 2v5a1 1 0 0 0 1 1h5"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>', 'neutral', ['document', 'documents', 'doc', 'page', 'paper', '📄']],
  ['folder', '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>', 'neutral', ['directory', 'dir', '📁']],
  ['database', '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/>', 'neutral', ['db', 'data', 'storage', '🗄']],
  ['search', '<path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/>', 'neutral', ['find', 'lookup', '🔍']],
  ['zap', '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>', 'neutral', ['lightning', 'flash', 'bolt', 'energy', 'fast', '⚡']],
  ['heart', '<path d="M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5"/>', 'neutral', ['love', 'health', '❤', '♥']],
  ['book', '<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>', 'neutral', ['docs', 'documentation', 'manual', 'guide', 'knowledge', 'reference', '📖', '📚']],
  ['tool', '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z"/>', 'neutral', ['tools', 'wrench', 'utility', '🛠', '🔧']],
  ['settings', '<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"/><circle cx="12" cy="12" r="3"/>', 'neutral', ['gear', 'cog', 'config', 'configuration', '⚙']],
  ['cloud', '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>', 'neutral', ['☁']],
  ['bug', '<path d="M12 20v-9"/><path d="M14 7a4 4 0 0 1 4 4v3a6 6 0 0 1-12 0v-3a4 4 0 0 1 4-4z"/><path d="M14.12 3.88 16 2"/><path d="M21 21a4 4 0 0 0-3.81-4"/><path d="M21 5a4 4 0 0 1-3.55 3.97"/><path d="M22 13h-4"/><path d="M3 21a4 4 0 0 1 3.81-4"/><path d="M3 5a4 4 0 0 0 3.55 3.97"/><path d="M6 13H2"/><path d="m8 2 1.88 1.88"/><path d="M9 7.13V6a3 3 0 1 1 6 0v1.13"/>', 'neutral', ['defect', '🐛']],
  ['chart', '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>', 'neutral', ['bar-chart', 'analytics', 'metrics', 'statistics', '📊']],
  ['globe', '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>', 'neutral', ['world', 'web', 'internet', 'earth', '🌐']],
  ['mail', '<path d="m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7"/><rect x="2" y="4" width="20" height="16" rx="2"/>', 'neutral', ['email', 'e-mail', 'envelope', '✉', '📧']],
  ['link', '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>', 'neutral', ['chain', 'url', 'hyperlink', '🔗']],
  ['calendar', '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/>', 'neutral', ['date', 'schedule', 'event', '📅']],
  ['map', '<path d="M14.106 5.553a2 2 0 0 0 1.788 0l3.659-1.83A1 1 0 0 1 21 4.619v12.764a1 1 0 0 1-.553.894l-4.553 2.277a2 2 0 0 1-1.788 0l-4.212-2.106a2 2 0 0 0-1.788 0l-3.659 1.83A1 1 0 0 1 3 19.381V6.618a1 1 0 0 1 .553-.894l4.553-2.277a2 2 0 0 1 1.788 0z"/><path d="M15 5.764v15"/><path d="M9 3.236v15"/>', 'neutral', ['roadmap', 'journey', '🗺']],
  ['puzzle', '<path d="M15.39 4.39a1 1 0 0 0 1.68-.474 2.5 2.5 0 1 1 3.014 3.015 1 1 0 0 0-.474 1.68l1.683 1.682a2.414 2.414 0 0 1 0 3.414L19.61 15.39a1 1 0 0 1-1.68-.474 2.5 2.5 0 1 0-3.014 3.015 1 1 0 0 1 .474 1.68l-1.683 1.682a2.414 2.414 0 0 1-3.414 0L8.61 19.61a1 1 0 0 0-1.68.474 2.5 2.5 0 1 1-3.014-3.015 1 1 0 0 0 .474-1.68l-1.683-1.682a2.414 2.414 0 0 1 0-3.414L4.39 8.61a1 1 0 0 1 1.68.474 2.5 2.5 0 1 0 3.014-3.015 1 1 0 0 1-.474-1.68l1.683-1.682a2.414 2.414 0 0 1 3.414 0z"/>', 'neutral', ['plugin', 'plugins', 'extension', 'module', '🧩']],
  ['brain', '<path d="M12 18V5"/><path d="M15 13a4.17 4.17 0 0 1-3-4 4.17 4.17 0 0 1-3 4"/><path d="M17.598 6.5A3 3 0 1 0 12 5a3 3 0 1 0-5.598 1.5"/><path d="M17.997 5.125a4 4 0 0 1 2.526 5.77"/><path d="M18 18a4 4 0 0 0 2-7.464"/><path d="M19.967 17.483A4 4 0 1 1 12 18a4 4 0 1 1-7.967-.517"/><path d="M6 18a4 4 0 0 1-2-7.464"/><path d="M6.003 5.125a4 4 0 0 0-2.526 5.77"/>', 'neutral', ['ai', 'mind', 'intelligence', 'thinking', '🧠']],
  ['sparkles', '<path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"/><path d="M20 2v4"/><path d="M22 4h-4"/><circle cx="4" cy="20" r="2"/>', 'neutral', ['sparkle', 'magic', '✨']],
  ['download', '<path d="M12 15V3"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/>', 'neutral', ['⬇']],
  ['server', '<rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>', 'neutral', ['backend', 'host']],
  ['layers', '<path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"/><path d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12"/><path d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17"/>', 'neutral', ['stack', 'architecture', 'layer']],
  ['bell', '<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>', 'neutral', ['notification', 'notifications', '🔔']],
  ['eye', '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>', 'neutral', ['view', 'visible', 'observe', 'watch', '👁']],
  ['pin', '<path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/>', 'neutral', ['location', '📍', '📌']],
  ['trophy', '<path d="M10 14.66v1.626a2 2 0 0 1-.976 1.696A5 5 0 0 0 7 21.978"/><path d="M14 14.66v1.626a2 2 0 0 0 .976 1.696A5 5 0 0 1 17 21.978"/><path d="M18 9h1.5a1 1 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M6 9a6 6 0 0 0 12 0V3a1 1 0 0 0-1-1H7a1 1 0 0 0-1 1z"/><path d="M6 9H4.5a1 1 0 0 1 0-5H6"/>', 'neutral', ['award', 'win', 'winner', 'champion', '🏆']],
  ['home', '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>', 'neutral', ['house', '🏠']],
  ['note', '<path d="M13 21h8"/><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/>', 'neutral', ['edit', 'write', 'pencil', '📝', '✏']],
  ['bot', '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>', 'neutral', ['robot', 'agent', '🤖']],
  ['like', '<path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/><path d="M7 10v12"/>', 'good', ['thumbs-up', 'upvote', 'recommend', 'recommended', '👍']],
  ['tag', '<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"/>', 'neutral', ['label', '🏷']],
  ['gift', '<path d="M12 7v14"/><path d="M20 11v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8"/><path d="M7.5 7a1 1 0 0 1 0-5A4.8 8 0 0 1 12 7a4.8 8 0 0 1 4.5-5 1 1 0 0 1 0 5"/><rect x="3" y="7" width="18" height="4" rx="1"/>', 'neutral', ['present', 'reward', '🎁']],
  ['monitor', '<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>', 'neutral', ['desktop', 'screen', 'display', '🖥']],
  ['learn', '<path d="M21.42 10.922a1 1 0 0 0-.019-1.838L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.832l8.57 3.908a2 2 0 0 0 1.66 0z"/><path d="M22 10v6"/><path d="M6 12.5V16a6 3 0 0 0 12 0v-3.5"/>', 'neutral', ['study', 'education', 'student', 'course', '🎓']],
];

// ==================== 索引（模块加载期构建一次） ====================

interface ItemIconSpec {
  svg: string;
  tone: ItemTone;
}

/**
 * 图标索引按需构建（首次访问时惰性初始化）。
 *
 * ⚠️ 不能改成模块顶层的 `const ICON_INDEX = (() => ...)()`：索引构建会在
 * **模块求值期间**就调用 `normalizeIconToken()`，而 `normalizeIconToken()`
 * 又读取模块顶层的 `const FORMAT_CHARS_RE`——在模块自己的求值阶段读取
 * 还没完成初始化的顶层 const，会直接抛 `ReferenceError: Cannot access
 * 'FORMAT_CHARS_RE' before initialization`（TDZ），让整个侧边栏入口
 * 无法执行、页面白屏。
 *
 * 这个问题曾实际发生过（`learn-launch-bridge-DDqutSJQ.js` 打包产物，
 * 报错里的 `H0` 就是打包器把 `FORMAT_CHARS_RE` 压缩后的名字）。测试套件
 * 只在 esbuild 产物上跑，而 esbuild 打包时会把 const 降级成 var、并把
 * 索引构建挪到正则赋值之前，于是源码级的 TDZ 在测试里被掩盖、到真实
 * 扩展产物里才暴露——因此这里必须保持惰性求值，不能退回顶层 IIFE。
 */
let iconIndexCache: ReadonlyMap<string, ItemIconSpec> | null = null;

function iconIndex(): ReadonlyMap<string, ItemIconSpec> {
  if (iconIndexCache !== null) return iconIndexCache;
  const map = new Map<string, ItemIconSpec>();
  /** 别名归属（规范名），只用于冲突报错时指明是谁撞了谁 */
  const owners = new Map<string, string>();
  const claim = (rawKey: string, name: string, spec: ItemIconSpec): void => {
    const key = normalizeIconToken(rawKey);
    if (!key) {
      throw new Error(`[ItemIcons] 图标 "${name}" 存在归一后为空的名字 / 别名`);
    }
    const owner = owners.get(key);
    if (owner !== undefined && owner !== name) {
      throw new Error(`[ItemIcons] 图标名 "${key}" 被多个图标声明（${owner} / ${name}）`);
    }
    owners.set(key, name);
    map.set(key, spec);
  };
  for (const [name, svg, tone = 'neutral', aliases = []] of ROWS) {
    const spec: ItemIconSpec = { svg, tone };
    claim(name, name, spec);
    for (const alias of aliases) claim(alias, name, spec);
  }
  iconIndexCache = map;
  return map;
}

/** 规范图标名（提示词按此顺序教给模型；与图标表同序） */
export const ITEM_ICON_NAMES: readonly string[] = ROWS.map(([name]) => name);

/** 明确表示「不要图标」的 token（与图标别名互斥：命中即不查图标表） */
const NO_ICON_TOKENS: ReadonlySet<string> = new Set([
  '',
  'none',
  'no-icon',
  'noicon',
  'without-icon',
  'blank',
  'empty',
  'off',
]);

/** 色调别名（宽容输入：常见同义词与颜色词；产物只输出受控枚举） */
const TONE_ALIASES: ReadonlyMap<string, ItemTone> = new Map<string, ItemTone>([
  ['good', 'good'],
  ['success', 'good'],
  ['ok', 'good'],
  ['done', 'good'],
  ['pass', 'good'],
  ['green', 'good'],
  ['positive', 'good'],
  ['up', 'good'],
  ['info', 'info'],
  ['primary', 'info'],
  ['blue', 'info'],
  ['accent', 'info'],
  ['warn', 'warn'],
  ['warning', 'warn'],
  ['caution', 'warn'],
  ['amber', 'warn'],
  ['yellow', 'warn'],
  ['orange', 'warn'],
  ['bad', 'bad'],
  ['error', 'bad'],
  ['danger', 'bad'],
  ['fail', 'bad'],
  ['failed', 'bad'],
  ['red', 'bad'],
  ['negative', 'bad'],
  ['down', 'bad'],
  ['critical', 'bad'],
  ['neutral', 'neutral'],
  ['default', 'neutral'],
  ['gray', 'neutral'],
  ['grey', 'neutral'],
  ['muted', 'neutral'],
  ['normal', 'neutral'],
] as const);

// ==================== 解析 ====================

/**
 * 归一时剔除的格式字符：emoji 变体选择符（U+FE0E / U+FE0F）与零宽字符
 * （U+200B–U+200D）——同一个 emoji 的不同书写形态都落到同一索引键。
 * 用码点构造而不是写字面量：这些字符在源码里不可见，字面量极易被编辑器、
 * 格式化工具或复制粘贴悄悄破坏。
 */
const FORMAT_CHARS_RE = new RegExp(
  `[${String.fromCharCode(0xfe0e, 0xfe0f)}${String.fromCharCode(0x200b)}-${String.fromCharCode(0x200d)}]`,
  'g',
);

/**
 * 图标 token 归一：大小写、全角字符、下划线 / 空格 / 驼峰、emoji 变体
 * 选择符都收敛到同一形态——模型怎么写都能落到同一条索引上。
 */
export function normalizeIconToken(raw: string): string {
  return raw
    .normalize('NFKC')
    // 剔除 emoji 变体选择符 / 零宽字符（见 FORMAT_CHARS_RE）
    .replace(FORMAT_CHARS_RE, '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[_\s]+/g, '-')
    .replace(/^[-_:;,.\s]+|[-_:;,.\s]+$/g, '');
}

/** 色调 token → 受控枚举（认不出返回 null） */
export function resolveItemTone(raw: string): ItemTone | null {
  const token = normalizeIconToken(raw);
  if (!token) return null;
  return TONE_ALIASES.get(token) ?? null;
}

export interface ResolvedItemIcon {
  /**
   * none = 明确不要图标（[none] / 缺省且无整组默认图标）；
   * icon = 命中图标表；
   * fallback = 写了但认不出 → 中性圆点占位（不丢条目、不显示原始 token）。
   */
  kind: 'none' | 'icon' | 'fallback';
  /** 命中图标表时的内联 SVG 片段（其余为空串） */
  svg: string;
  /** 图标自带 / token 指定的默认色调（未指定时为图标自带色调） */
  tone: ItemTone;
}

/**
 * 解析条目首行方括号里的图标 token（"check" / "check:good" / "✅" …）。
 * 纯函数、永不抛出：任何输入都有确定归宿。
 */
export function resolveItemIcon(raw: string): ResolvedItemIcon {
  const token = normalizeIconToken(raw);
  const index = iconIndex();

  // 「图标:色调」与「色调:图标」两种写法都认（按哪一半能解析成色调判定）
  let iconToken = token;
  let tone: ItemTone | null = null;
  const separator = token.search(/[:|,]/);
  if (separator >= 0) {
    const left = token.slice(0, separator);
    const right = token.slice(separator + 1);
    const leftTone = resolveItemTone(left);
    if (leftTone && !index.has(left) && index.has(right)) {
      iconToken = right;
      tone = leftTone;
    } else {
      iconToken = left;
      tone = resolveItemTone(right);
    }
  }

  // 显式写了色调的「不要图标」（[none:info]）保留色调：条目组只给图标着色时用不到，
  // 流程图的节点底色要用
  if (NO_ICON_TOKENS.has(iconToken)) return { kind: 'none', svg: '', tone: tone ?? 'neutral' };

  const spec = index.get(iconToken);
  if (spec) return { kind: 'icon', svg: spec.svg, tone: tone ?? spec.tone };

  // 认不出：中性圆点占位。token 本身若是色调词（[good]）则保留其颜色
  return { kind: 'fallback', svg: '', tone: tone ?? resolveItemTone(iconToken) ?? 'neutral' };
}

/**
 * 内联 SVG 片段 → 图标元素（描边取 currentColor，颜色由宿主 CSS 决定）。
 * className / size 由调用方给（都是宿主常量，不含模型字符串）：条目组用 18px 的
 * .items-icon，流程图的节点图标与小方块各用各的尺寸。
 */
export function renderItemIconSvg(svg: string, className = 'items-icon', size = 18): string {
  return (
    `<svg class="${className}" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none"` +
    ` stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"` +
    ` aria-hidden="true" focusable="false">${svg}</svg>`
  );
}
