/**
 * 注入荷载自包含审计。
 *
 * 背景：`chrome.scripting.executeScript({ func })` / `Runtime.callFunctionOn` 只带
 * **函数源码**——模块级常量、辅助函数、类型以外的任何闭包绑定都不会随注入
 * 带入，页面里执行时就是 ReferenceError。只检查「序列化后能求值成函数」抓不到
 * 这类问题（求值成功，调用才炸），而逐个用例跑到每条分支又不现实。
 *
 * 做法：用 TypeScript 编译器把函数源码解析成 AST，收集函数内**声明**的名字与
 * **引用**的名字，两者相减即自由标识符；自由标识符只允许是页面全局（白名单）。
 * 类型位置（类型标注、`as X`、类型声明）不计：它们在运行期不存在。
 *
 * 用法：assertSelfContained(check, payloadFunction, '标签')。
 */
import ts from 'typescript';

/** 页面 / 扩展隔离世界里运行期存在的全局（荷载允许引用的全部外部名字）。 */
const PAGE_GLOBALS: ReadonlySet<string> = new Set([
  // window / DOM
  'window', 'document', 'navigator', 'location', 'globalThis', 'self', 'CSS', 'NodeFilter', 'Node',
  'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLLabelElement', 'HTMLSelectElement',
  'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLIFrameElement', 'ShadowRoot', 'Document', 'EventTarget',
  'DOMRect', 'DOMRectList', 'XPathResult', 'FileList', 'getComputedStyle', 'requestAnimationFrame',
  'cancelAnimationFrame', 'matchMedia',
  // 事件
  'Event', 'MouseEvent', 'KeyboardEvent', 'PointerEvent', 'DragEvent', 'DataTransfer', 'File', 'FileReader',
  'CustomEvent', 'DOMException', 'FocusEvent', 'InputEvent', 'WheelEvent', 'Touch', 'ClipboardEvent',
  // 语言内建
  'undefined', 'NaN', 'Infinity', 'globalThis',
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Error', 'TypeError', 'RangeError',
  'SyntaxError', 'Promise', 'Math', 'JSON', 'Date', 'RegExp', 'Set', 'Map', 'WeakMap', 'WeakSet', 'WeakRef',
  'ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Uint8Array', 'Uint8ClampedArray', 'Uint16Array',
  'Uint32Array', 'Int8Array', 'Int16Array', 'Int32Array', 'Float32Array', 'Float64Array', 'BigInt64Array',
  'BigUint64Array', 'Proxy', 'Reflect', 'Intl', 'Iterator',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI',
  'decodeURI', 'structuredClone', 'queueMicrotask', 'atob', 'btoa', 'TextEncoder', 'TextDecoder', 'URL',
  'Blob', 'AbortController', 'AbortSignal', 'EventSource', 'Image', 'Option', 'FormData', 'Headers',
  'performance', 'crypto', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'DOMParser', 'XMLHttpRequest', 'fetch', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver',
  'Range', 'Selection', 'getSelection', 'CustomElementRegistry', 'customElements', 'VisualViewport',
  // 扩展隔离世界专有
  'chrome',
]);

/** 收集绑定模式（含解构）里声明的全部名字。 */
function declarePattern(name: ts.BindingName, declared: Set<string>): void {
  if (ts.isIdentifier(name)) declared.add(name.text);
  else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name))
    for (const element of name.elements)
      if (ts.isBindingElement(element)) declarePattern(element.name, declared);
}

const DECLARING_WITH_NAME = [
  ts.isVariableDeclaration, ts.isParameter, ts.isBindingElement, ts.isFunctionDeclaration,
  ts.isFunctionExpression, ts.isClassDeclaration, ts.isClassExpression, ts.isTypeParameterDeclaration,
  ts.isInterfaceDeclaration, ts.isTypeAliasDeclaration, ts.isEnumDeclaration, ts.isEnumMember,
  ts.isImportClause, ts.isImportSpecifier, ts.isNamespaceImport, ts.isNamespaceExport, ts.isExportSpecifier,
] as const;

/** 注入荷载的函数形态（注入只带源码，参数与返回值在这里不重要）。 */
export type InjectedPayload = (...args: any[]) => unknown;

/**
 * 函数源码里的自由标识符（被引用、却既不是函数内声明的名字、也不是参数）。
 * 顶层函数自身的名字（函数声明递归引用自己）视为已声明。
 */
export function freeIdentifiersOf(func: InjectedPayload, params: readonly string[] = []): string[] {
  const source = func.toString();
  const file = ts.createSourceFile('payload.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declared = new Set<string>(params);
  const referenced = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return; // 类型位置在运行期不存在
    if (ts.isParameter(node)) declarePattern(node.name, declared);
    else if (ts.isVariableDeclaration(node)) declarePattern(node.name, declared);
    else if (ts.isCatchClause(node) && node.variableDeclaration) declarePattern(node.variableDeclaration.name, declared);
    // 函数 / 类 / 类型 / 枚举的声明名在下方统一计入 declared
    if (ts.isIdentifier(node) && node.parent) {
      const parent = node.parent;
      // 声明名（函数 / 类 / 类型 / 枚举 … 的名字）：计入已声明，不算引用
      if (DECLARING_WITH_NAME.some((is) => is(parent)) && (parent as { name?: ts.Node }).name === node) {
        declared.add(node.text);
        ts.forEachChild(node, visit);
        return;
      }
      // 非计算属性名（a.b 的 b、{ a: 1 } 的 a、访问器名）是键，不是引用
      const isNonComputedProperty =
        ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) ||
          ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isGetAccessor(parent) ||
          ts.isSetAccessor(parent)) && parent.name === node);
      const isLabel =
        (ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) &&
        parent.label === node;
      // { a } 的 a 既是键也是引用
      if (ts.isShorthandPropertyAssignment(parent) || (!isNonComputedProperty && !isLabel))
        referenced.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(file, visit);
  return [...referenced].filter((name) => !declared.has(name)).sort();
}

/**
 * 断言一个注入荷载自包含：自由标识符全部是页面全局。
 * 失败信息直接点名越界的标识符——那就是注入后会 ReferenceError 的那个名字。
 */
export function assertSelfContained(
  check: (condition: boolean, label: string, detail?: unknown) => void,
  func: InjectedPayload,
  label: string,
): void {
  const name = func.name || '(anonymous)';
  const free = freeIdentifiersOf(func, [name]);
  const leaked = free.filter((identifier) => !PAGE_GLOBALS.has(identifier));
  check(
    leaked.length === 0,
    `${label}：注入荷载自包含（自由标识符只能是页面全局）`,
    leaked.length ? { leaked, free } : undefined,
  );
}
