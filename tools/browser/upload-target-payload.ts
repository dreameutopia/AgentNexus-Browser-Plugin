/**
 * 上传目标解析荷载（注入目标 frame 的隔离世界执行，自包含）——
 * browser_upload(action="set_files") 的页面侧「目标判定」唯一事实源。
 *
 * 职责：把 scan 返回的凭证翻译成一个**可装载的落点**。装载有三种落点，分别
 * 对应三种后续通路，判定只在这里做一次（原生通道、注入通道都消费同一份结论）：
 *
 *   - `input`       ：目标自身是 / 包含 / 关联着一个 file input。返回该 input 的
 *                     引用（inputElementId）、跨 Shadow DOM 的定位路径（path）、
 *                     multiple/accept/禁用状态，以及「可见的 label 代理面」
 *                     （activationElementId，若有）——隐藏 input 的标签可点，
 *                     可信点击它会打开该 input 的文件选择器。
 *   - `activatable` ：目标没有 input，但自身可点击（「选择文件」按钮、role=button
 *                     壳）。宿主随后做诱导：先 arm 记录现状 → 可信点击 → collect。
 *   - `drop`        ：目标既无 input 也不可点击（纯拖拽区）→ 走拖放装载。
 *
 * 诱导三相位（宿主驱动）：
 *   resolve ：不做任何改动，只判定当前落点。
 *   arm     ：点击**之前**记录页面现有的全部 file input 与拖放面（快照）。
 *   collect ：点击**之后**比对快照——页面新挂载的 file input 就是该控件被诱导
 *             出来的选择器（懒创建 / 点开面板后才渲染都是这一类）；没有新 input
 *             时看是否有新露出的拖放面；都没有则如实返回 none，绝不猜。
 *
 * 为什么靠「前后差分」而不是全页找 input：全页搜会把别的上传控件的 input 认成
 * 自己的，把文件装进无关控件是真实的误上传事故来源。差分只认**这次点击之后
 * 才出现**的节点；出现多个且无法按「位于顶层弹层内」唯一化时，明确报歧义并
 * 让模型重新 scan——面板打开后 scan 自然会列出新的 input_file 行。
 *
 * Shadow DOM：所有「查找 / 归属 / 路径」都走 composed tree（穿透开放与封闭
 * 影子根，后者经扩展专有的 chrome.dom.openOrClosedShadowRoot）。自定义程度高
 * 的上传组件（Web Component 包壳）的 input 几乎总在影子树里，按 light DOM 找
 * 会恒定判成「没有 input」。
 *
 * 注入约束：本函数必须完全自包含（闭包不随注入带入），只能引用自身参数与
 * 页面全局；挂在 window 上的诱导状态只存在于扩展隔离世界，页面不可见。
 */

/**
 * 诱导相位：
 *   - resolve ：不做任何改动，只判定当前落点。
 *   - arm     ：点击**之前**记录页面现有的全部 file input 与拖放面（快照）。
 *   - click   ：合成点击（pointer/mouse 序列，无用户激活）——可信点击做不了时的
 *               降级：足以让页面里的点击处理器把 input 挂出来，但打不开选择器。
 *   - collect ：点击**之后**比对快照——页面新挂载的 file input 就是该控件被诱导
 *               出来的选择器（懒创建 / 点开面板后才渲染都是这一类）；没有新 input
 *               时看是否有新露出的拖放面；都没有则如实返回 none，绝不猜。
 */
export type UploadTargetPhase = 'resolve' | 'arm' | 'click' | 'collect';

/**
 * 跨影子根的定位路径（文档 → 目标方向）。
 * 每一步是「在上一命中节点的范围内」执行的选择器；`shadow=true` 表示该选择器
 * 要在上一命中节点的影子根里执行。供 CDP DOM 域逐级 querySelector 使用。
 */
export interface UploadPierceStep {
  selector: string;
  shadow: boolean;
}

/** 目标 input 的稳定属性快照——原生通道跨 frame 定位后据此交叉核对，防止装错节点。 */
export interface UploadTargetFingerprint {
  id: string;
  name: string;
  multiple: boolean;
  accept: string;
}

export type UploadTargetResolution =
  | {
      ok: true;
      kind: 'input';
      /** 解析出的 file input 自身的引用（装载的真正落点） */
      inputElementId: string;
      /** 跨影子根定位路径；null = 无法用选择器表达（宿主改走其它通路） */
      path: UploadPierceStep[] | null;
      fingerprint: UploadTargetFingerprint;
      disabled: boolean;
      /** 隐藏 input 的已渲染 label（可信点击它会打开该 input 的文件选择器） */
      activationElementId?: string;
    }
  | {
      ok: true;
      kind: 'activatable';
      /** 真正被点击的元素：目标自身，或拖放区/容器里内嵌的「选择文件」按钮 */
      activationElementId: string;
      /** 目标自身的跨影子根定位路径（原生通道据此用 DOM 域搜索封闭影子根里看不见的 input）；无法表达为 null */
      path: UploadPierceStep[] | null;
    }
  | { ok: true; kind: 'drop'; dropElementId: string; path: UploadPierceStep[] | null }
  | { ok: true; kind: 'none' }
  | { ok: true; kind: 'armed' }
  | { ok: true; kind: 'clicked' }
  | {
      ok: false;
      code: 'STALE_ELEMENT' | 'TARGET_DISABLED' | 'AMBIGUOUS_TARGET' | 'INDUCTION_STATE_LOST';
      error: string;
    };

export async function resolveUploadTargetPayload(
  phase: UploadTargetPhase,
  elementId: string,
  token: string,
): Promise<UploadTargetResolution> {
  type Registry = {
    register(element: Element): string;
    resolve(id: string): Element | null;
    describe?(element: Element): { states?: { disabled?: boolean } };
  };
  // 以下常量必须声明在函数体内：注入只带函数源码，模块级绑定不会被带入。
  /** 诱导快照在隔离世界 window 上的键（页面世界看不到这个属性）。 */
  const INDUCTION_STATE_KEY = '__anxUploadInduction';
  /** 点击后新露出的上传面最常出现的位置：顶层弹层（对话框 / 抽屉 / 气泡）。 */
  const TOP_LAYER_SELECTOR =
    'dialog[open],[popover]:popover-open,[role="dialog"],[role="alertdialog"],[aria-modal="true"],[class*="modal" i],[class*="dialog" i],[class*="drawer" i],[class*="popup" i]';
  /** 原生拖放面特征：原生拖放回调，或被广泛使用的拖放区命名约定。 */
  const DROP_SURFACE_SELECTOR =
    '[ondrop],[ondragover],[ondragenter],[data-dropzone],[data-drop],[data-file-drop],[class*="dropzone" i],[class*="drop-zone" i],[class*="upload-drag" i]';
  const DISABLED_ANCESTOR_SELECTOR =
    '[inert],[aria-disabled="true"],[data-disabled]:not([data-disabled="false"])';
  const scope = window as unknown as Record<string, unknown>;
  const registry = (document as unknown as { __agentNexusReferences?: Registry })
    .__agentNexusReferences;

  const fail = (
    code: 'STALE_ELEMENT' | 'TARGET_DISABLED' | 'AMBIGUOUS_TARGET' | 'INDUCTION_STATE_LOST',
    error: string,
  ): UploadTargetResolution => ({
    ok: false,
    code,
    error,
  });

  const STALE = () =>
    fail(
      'STALE_ELEMENT',
      'STALE_ELEMENT：目标引用已失效（页面已变化），重新 browser_upload(action="scan") 获取上传控件凭证',
    );

  if (!registry || typeof registry.resolve !== 'function' || typeof registry.register !== 'function')
    return STALE();

  // ── composed tree 基础件 ────────────────────────────────────────────
  const shadowOf = (el: Element): ShadowRoot | null => {
    try {
      return (
        el.shadowRoot ||
        (globalThis as unknown as {
          chrome?: { dom?: { openOrClosedShadowRoot?: (node: Element) => ShadowRoot | null } };
        }).chrome?.dom?.openOrClosedShadowRoot?.(el) ||
        null
      );
    } catch {
      return el.shadowRoot;
    }
  };
  const parentOf = (el: Element): Element | null =>
    el.parentElement || ((el.getRootNode() as ShadowRoot | Document) as ShadowRoot)?.host || null;
  const closestComposed = (el: Element, selector: string): Element | null => {
    let node: Element | null = el;
    for (let depth = 0; node && depth < 128; depth++) {
      if (node.matches(selector)) return node;
      node = parentOf(node);
    }
    return null;
  };
  /** 穿透全部影子根的后代查询（含 root 自身命中）。有界：节点数与耗时双保险。 */
  const deepQueryAll = (root: Element | ShadowRoot | Document, selector: string): Element[] => {
    const found: Element[] = [];
    const started = performance.now();
    if (root instanceof Element && root.matches(selector)) found.push(root);
    const seenRoots = new Set<Node>([root]);
    // 逐层遍历：每到一个影子宿主就把它的影子根排进下一轮
    const visit = (current: Element | ShadowRoot): void => {
      const walker = document.createTreeWalker(current as unknown as Node, 1);
      let cursor: Node | null;
      while ((cursor = walker.nextNode())) {
        const el = cursor as Element;
        if (el.matches(selector)) found.push(el);
        const shadow = shadowOf(el);
        if (shadow && !seenRoots.has(shadow) && seenRoots.size < 256) {
          seenRoots.add(shadow);
          visit(shadow);
        }
        if (found.length > 2000 || performance.now() - started > 1500) return;
      }
    };
    visit(root as Element | ShadowRoot);
    return found;
  };
  const isRendered = (el: Element): boolean => {
    if (!el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    let node: Element | null = el;
    for (let depth = 0; node && depth < 128; depth++) {
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      node = parentOf(node);
    }
    return true;
  };
  const isClickable = (el: Element): boolean =>
    el.localName === 'button' ||
    el.localName === 'a' ||
    el.localName === 'label' ||
    el.matches('[role="button"],[onclick],[tabindex]:not([tabindex="-1"])') ||
    window.getComputedStyle(el).cursor === 'pointer';
  const isDropSurface = (el: Element): boolean => el.matches(DROP_SURFACE_SELECTOR);
  /** 表单提交按钮：对它做诱导点击提交的是整张表单，绝不能当上传入口。 */
  const isSubmitControl = (el: Element): boolean => {
    if (el.localName !== 'button' && el.localName !== 'input') return false;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (el.localName === 'input') return type === 'submit' || type === 'image';
    return (type === 'submit' || !type) && !!closestComposed(el, 'form');
  };
  const UPLOAD_LABEL =
    /upload|attachments?|选择文件|选择附件|上传|附件|添加文件|浏览文件|导入文件|(?:choose|select|pick|add|browse)\s*files?/i;
  /**
   * 诱导点击的落点。目标自身可点击就用它；容器/拖放区里若内嵌了带上传语义的
   * 按钮（「选择文件」），优先点那个按钮——由它打开的选择器可以被原生代填，
   * 而对容器盲点一下可能只命中一段提示文字。没有任何可点的返回 null。
   */
  const activationSurfaceOf = (target: Element): Element | null => {
    const nested = deepQueryAll(target, 'button,[role="button"],input[type="button"],[onclick]').filter(
      (el) => el !== target && isRendered(el) && !isSubmitControl(el),
    );
    const hinted = nested.filter((el) =>
      UPLOAD_LABEL.test(`${el.getAttribute('aria-label') || ''} ${el.textContent || ''}`),
    );
    if (hinted.length === 1) return hinted[0];
    if (isClickable(target) && !isSubmitControl(target)) return target;
    return nested.length === 1 ? nested[0] : null;
  };
  const isFileInput = (n: Element | null): n is HTMLInputElement =>
    !!n && n.localName === 'input' && (n as HTMLInputElement).type === 'file';
  const isDisabled = (el: Element): boolean => {
    if (el.matches(':disabled')) return true;
    if (registry.describe?.(el)?.states?.disabled) return true;
    return !!closestComposed(el, DISABLED_ANCESTOR_SELECTOR);
  };

  /** 紧凑控件：所在子树元素数不超过 80。页面级容器不算——按它认领会跨控件族。 */
  const isCompact = (el: Element | ShadowRoot): boolean => deepQueryAll(el, '*').length <= 80;
  const isUploadHinted = (el: Element): boolean =>
    UPLOAD_LABEL.test(
      `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${el.textContent || ''} ${el.id} ${el.getAttribute('class') || ''}`,
    );
  /**
   * 目标归属的 file input。多个候选时不猜，返回 null。
   *
   * 结构证据由强到弱：自身 → label 关联 → 子树内唯一包含 →（目标可点击时）
   * 同一紧凑父节点内紧邻的唯一 input → 紧凑且带上传语义的祖先内恰好一个 input。
   * 后两条只对可点击的按钮类目标成立：拖放面 / 容器自成一处上传面，而相邻的
   * 上传控件互为兄弟节点在真实页面里是常态，按邻近关系认领会跨控件族装错。
   */
  const ownedInputOf = (target: Element): HTMLInputElement | null => {
    if (isFileInput(target)) return target;
    const label = target.localName === 'label' ? (target as HTMLLabelElement) : closestComposed(target, 'label');
    if (label) {
      const control = (label as HTMLLabelElement).control;
      if (isFileInput(control)) return control;
    }
    const inner = deepQueryAll(target, 'input[type="file"]');
    if (inner.length === 1) return inner[0] as HTMLInputElement;
    if (inner.length > 1 || !isClickable(target)) return null;
    // 影子根的直接子节点没有 parentElement：用所在的影子根作为「父节点」范围
    const ownRoot = target.getRootNode() as ShadowRoot | Document;
    const parentScope: Element | ShadowRoot | null =
      target.parentElement ?? ((ownRoot as Node) !== (document as Node) ? (ownRoot as ShadowRoot) : null);
    const adjacent = [target.previousElementSibling, target.nextElementSibling].find(isFileInput);
    if (parentScope && adjacent && isCompact(parentScope)) {
      const owned = deepQueryAll(parentScope, 'input[type="file"]');
      if (owned.length === 1 && owned[0] === adjacent) return adjacent;
    }
    for (let ancestor = parentOf(target), depth = 0; ancestor && depth < 3; depth++, ancestor = parentOf(ancestor)) {
      if (!isCompact(ancestor)) break;
      if (!isUploadHinted(ancestor)) continue;
      const owned = deepQueryAll(ancestor, 'input[type="file"]');
      return owned.length === 1 ? (owned[0] as HTMLInputElement) : null;
    }
    return null;
  };

  /** 节点在其所在根（文档或影子根）内的唯一选择器；造不出来返回 null。 */
  const selectorWithin = (node: Element, root: Document | ShadowRoot): string | null => {
    const id = node.getAttribute('id');
    if (id) {
      const byId = '#' + CSS.escape(id);
      try {
        if (root.querySelectorAll(byId).length === 1 && root.querySelector(byId) === node) return byId;
      } catch {
        /* 非法 id 转义失败 → 退到结构路径 */
      }
    }
    const parts: string[] = [];
    let cursor: Element | null = node;
    for (let depth = 0; cursor && depth < 64; depth++) {
      const current: Element = cursor;
      const parent = current.parentElement;
      let part = current.localName;
      if (parent) {
        const tag = current.localName;
        const sameTag = Array.from(parent.children).filter((child) => child.localName === tag);
        if (sameTag.length > 1) part += `:nth-of-type(${sameTag.indexOf(current) + 1})`;
      }
      parts.unshift(part);
      if (!parent) {
        const selector = parts.join(' > ');
        try {
          return root.querySelectorAll(selector).length === 1 && root.querySelector(selector) === node
            ? selector
            : null;
        } catch {
          return null;
        }
      }
      cursor = parent;
    }
    return null;
  };

  /** 文档 → 目标的跨影子根定位路径；任一段无法唯一表达则返回 null。 */
  const piercePath = (target: Element): UploadPierceStep[] | null => {
    const steps: UploadPierceStep[] = [];
    let node: Element | null = target;
    for (let depth = 0; node && depth < 16; depth++) {
      const root = node.getRootNode() as Document | ShadowRoot;
      const selector = selectorWithin(node, root);
      if (!selector) return null;
      steps.unshift({ selector, shadow: root !== document });
      if (root === document) return steps;
      node = (root as ShadowRoot).host;
    }
    return null;
  };

  const inputResolution = (input: HTMLInputElement): UploadTargetResolution => {
    if (isDisabled(input)) {
      return fail('TARGET_DISABLED', 'TARGET_DISABLED：该上传控件当前处于禁用状态，不能装载文件；先完成页面前置步骤后再试。');
    }
    const label = Array.from(input.labels || []).find(
      (candidate) => (candidate as Element) !== (input as Element) && isRendered(candidate),
    );
    return {
      ok: true,
      kind: 'input',
      inputElementId: registry.register(input),
      path: piercePath(input),
      fingerprint: {
        id: input.getAttribute('id') || '',
        name: input.getAttribute('name') || '',
        multiple: input.multiple,
        accept: input.getAttribute('accept') || '',
      },
      disabled: false,
      ...(label ? { activationElementId: registry.register(label) } : {}),
    };
  };

  const resolveTarget = (): Element | null => registry.resolve(elementId);

  // ── resolve：只判定，不改动 ────────────────────────────────────────
  if (phase === 'resolve') {
    const target = resolveTarget();
    if (!target) return STALE();
    const input = ownedInputOf(target);
    if (input) return inputResolution(input);
    if (isDisabled(target)) {
      return fail('TARGET_DISABLED', 'TARGET_DISABLED：该上传控件当前处于禁用状态，不能装载文件；先完成页面前置步骤后再试。');
    }
    const activation = activationSurfaceOf(target);
    if (activation)
      return {
        ok: true,
        kind: 'activatable',
        activationElementId: registry.register(activation),
        path: piercePath(target),
      };
    return { ok: true, kind: 'drop', dropElementId: elementId, path: piercePath(target) };
  }

  // ── arm：点击前快照 ─────────────────────────────────────────────────
  if (phase === 'arm') {
    const target = resolveTarget();
    if (!target) return STALE();
    scope[INDUCTION_STATE_KEY] = {
      token,
      inputs: deepQueryAll(document, 'input[type="file"]'),
      drops: deepQueryAll(document, DROP_SURFACE_SELECTOR),
    };
    return { ok: true, kind: 'armed' };
  }

  // ── click：合成点击（降级的诱导方式）──────────────────────────────────
  if (phase === 'click') {
    const target = resolveTarget();
    if (!target) return STALE();
    if (isDisabled(target)) {
      return fail('TARGET_DISABLED', 'TARGET_DISABLED：该上传控件当前处于禁用状态，未做任何点击；先完成页面前置步骤后再试。');
    }
    // 与真实鼠标按下-抬起同序：不少上传库在 pointerdown/mousedown 里记录
    // 「必须由点击触发」的标记，只发 click 会被它们忽略。
    const base = { bubbles: true, cancelable: true, composed: true, view: window, button: 0 };
    type EventCtor = new (type: string, init: object) => Event;
    const PointerEventCtor = (
      globalThis as unknown as { PointerEvent?: new (type: string, init: object) => Event }
    ).PointerEvent as EventCtor | undefined;
    const MouseEventCtor = MouseEvent as unknown as EventCtor | undefined;
    const fire = (type: string, ctor: EventCtor | undefined, buttons: number): void => {
      if (!ctor) return;
      try {
        target.dispatchEvent(new ctor(type, { ...base, buttons }));
      } catch {
        /* 单个事件构造失败不阻断后续序列 */
      }
    };
    fire('pointerdown', PointerEventCtor, 1);
    fire('mousedown', MouseEventCtor, 1);
    fire('pointerup', PointerEventCtor, 0);
    fire('mouseup', MouseEventCtor, 0);
    fire('click', MouseEventCtor, 0);
    return { ok: true, kind: 'clicked' };
  }

  // ── collect：点击后差分 ─────────────────────────────────────────────
  const state = scope[INDUCTION_STATE_KEY] as { token?: string; inputs?: Element[]; drops?: Element[] } | undefined;
  if (state) {
    delete scope[INDUCTION_STATE_KEY];
    if (state.token !== token) {
      return fail(
        'INDUCTION_STATE_LOST',
        'INDUCTION_STATE_LOST：诱导快照与本次操作不匹配（并发操作覆盖了页面侧状态），未装载任何文件；稍后重试。',
      );
    }
  }
  const before = new Set(state?.inputs || []);
  const beforeDrops = new Set(state?.drops || []);
  const target = resolveTarget();
  // 控件把 input 直接挂进自身（或关联 label）——最常见的结果
  if (target) {
    const own = ownedInputOf(target);
    if (own) return inputResolution(own);
  }
  const fresh = deepQueryAll(document, 'input[type="file"]').filter((input) => !before.has(input));
  if (fresh.length === 1) return inputResolution(fresh[0] as HTMLInputElement);
  if (fresh.length > 1) {
    const inTopLayer = fresh.filter((input) => closestComposed(input, TOP_LAYER_SELECTOR));
    const rendered = fresh.filter(isRendered);
    const picked = inTopLayer.length === 1 ? inTopLayer : rendered.length === 1 ? rendered : [];
    if (picked.length === 1) return inputResolution(picked[0] as HTMLInputElement);
    return fail(
      'AMBIGUOUS_TARGET',
      `AMBIGUOUS_TARGET：诱导后页面新增了 ${fresh.length} 个 file input，无法判定哪一个属于目标控件。` +
        '页面可能打开了上传面板——重新 browser_upload(action="scan")，对新的 input_file 行调用 set_files。',
    );
  }
  if (target && isDropSurface(target))
    return { ok: true, kind: 'drop', dropElementId: elementId, path: piercePath(target) };
  const freshZones = deepQueryAll(document, DROP_SURFACE_SELECTOR).filter(
    (zone) => !beforeDrops.has(zone) && isRendered(zone),
  );
  if (freshZones.length === 1)
    return { ok: true, kind: 'drop', dropElementId: registry.register(freshZones[0]), path: piercePath(freshZones[0]) };
  return { ok: true, kind: 'none' };
}
