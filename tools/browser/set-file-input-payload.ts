/**
 * 文件装载荷载（注入，自包含）——browser_upload(action="set_files") 注入通道的
 * 页面侧执行体。
 *
 * 什么时候走这条路：原生通道（CDP `DOM.setFileInputFiles`）不可用或被主动跳过
 * 时的回退——调试器被占用、目标在跨进程 frame 里、文件名无法原样落盘、浏览器
 * 开启了逐文件询问，或本次调用按隐私敏感处理（confirm=true，文件不落盘）。
 * 字节从会话工作区读出、分块注入页面、在页面里组装成 File：
 *
 *   - commit：赋给 file input → 立刻回读 → 派发 input/change → 再回读；
 *   - drop  ：向拖拽容器派发 dragenter → dragover → drop（与真实拖放同序）。
 *
 * 两条语义纪律：
 *
 *   1. **赋值后先回读再派发事件**。`input.files = …` 同步生效；回读不一致就
 *      绝不派发事件（宁可报「未装载」，也不让页面拿着空 files 跑一遍上传流程）。
 *   2. **事件派发后的回读只是如实转述**。不少上传库读完 change 事件里的 files
 *      会立刻重置 input（为了允许再次选择同名文件），此时回读为空是「页面已
 *      消费」而不是「装载失败」——报 cleared_by_page，不报错。
 *
 * 刻意豁免可见性/遮挡检查：隐藏 file input 是该控件族的正确形态。
 *
 * 字节完整性：`append` 收到块就**立刻解码成字节**并丢弃 base64 字符串——页面侧
 * 只保留最终字节（内存约为文件大小的 1 倍而不是 3 倍以上），组装时按
 * 「字节数逐字节段相符」校验，任何缺块/坏块在触碰 input 之前就会失败。
 *
 * 注入约束：本函数必须完全自包含（闭包不随注入带入），只能引用自身参数与
 * 页面全局；暂存区挂在扩展隔离世界的 window 上，页面世界不可见。
 */

/** 待装载文件的描述（宿主给出；name 即网站最终看到的文件名）。 */
export interface UploadPayloadSpec {
  name: string;
  size: number;
  mime: string;
  /** 文件最后修改时间（毫秒时间戳）；缺省取组装时刻 */
  lastModified?: number;
}

type BufferStore = Record<string, Uint8Array[]>;

export function setFileInputPayload(
  action: 'append' | 'commit' | 'drop' | 'cleanup',
  token: string,
  fileIndex: number,
  chunk: string,
  elementId: string,
  specs: UploadPayloadSpec[],
) {
  // 以下常量与辅助函数必须声明在函数体内：注入只带函数源码，模块级绑定不会被带入。
  /** 暂存区在隔离世界 window 上的键 */
  const BUFFER_ROOT_KEY = '__anxUploadBuffers';
  const STALE_ELEMENT =
    'STALE_ELEMENT：目标引用已失效（页面已变化），重新 browser_upload(action="scan") 获取上传控件凭证';
  const specIsValid = (spec: unknown): spec is UploadPayloadSpec =>
    !!spec &&
    typeof spec === 'object' &&
    typeof (spec as UploadPayloadSpec).name === 'string' &&
    !!(spec as UploadPayloadSpec).name &&
    typeof (spec as UploadPayloadSpec).size === 'number' &&
    Number.isSafeInteger((spec as UploadPayloadSpec).size) &&
    (spec as UploadPayloadSpec).size >= 0 &&
    typeof (spec as UploadPayloadSpec).mime === 'string';

  const scope = window as unknown as Record<string, unknown>;
  const store = scope[BUFFER_ROOT_KEY] as BufferStore | undefined;
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(token))
    return { error: 'INVALID_ARGUMENT：暂存标识无效，请重新执行 set_files' };
  const prefix = `__anx_up_${token}_`;
  const keyFor = (index: number): string => `${prefix}${index}`;
  const dropBuffers = (): void => {
    if (!store) return;
    for (const key of Object.keys(store)) if (key.startsWith(prefix)) delete store[key];
    if (!Object.keys(store).length) delete scope[BUFFER_ROOT_KEY];
  };

  if (action === 'append') {
    if (!Number.isSafeInteger(fileIndex) || fileIndex < 0 || fileIndex >= 64)
      return { error: 'INVALID_ARGUMENT：fileIndex 越界，请重新执行 set_files' };
    if (typeof chunk !== 'string')
      return { error: 'INVALID_ARGUMENT：chunk 必须是 base64 字符串，请重新执行 set_files' };
    // 空文件没有字节块：空串是合法的 no-op，不是缺块。
    if (!chunk.length) return { success: true, action, fileIndex, bytes: 0 };
    let bytes: Uint8Array;
    try {
      const binary = atob(chunk);
      bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    } catch {
      return {
        error: 'TRANSFER_CORRUPT：文件字节块不是合法 base64（注入可能被截断），请重新执行 set_files。',
      };
    }
    const buffers = store ?? (scope[BUFFER_ROOT_KEY] = {} as BufferStore);
    (buffers[keyFor(fileIndex)] ??= []).push(bytes);
    return { success: true, action, fileIndex, bytes: bytes.length };
  }

  if (action === 'cleanup') {
    dropBuffers();
    return { success: true, action };
  }

  try {
    const registry = (document as unknown as Record<string, unknown> & {
      __agentNexusReferences?: { resolve?: (id: string) => Element | null };
    }).__agentNexusReferences;
    const target = registry?.resolve?.(elementId) ?? null;
    if (!target) return { error: STALE_ELEMENT };
    if (!Array.isArray(specs) || !specs.length || !specs.every(specIsValid))
      return { error: 'INVALID_ARGUMENT：没有可装载的文件清单，请重新执行 set_files' };

    /** 按 specs 从暂存字节组装 File 列表（commit/drop 共用；任何不符都在触碰目标之前失败） */
    const assembleFiles = (): { files?: File[]; error?: string } => {
      const files: File[] = [];
      for (let index = 0; index < specs.length; index++) {
        const spec = specs[index];
        const parts = store?.[keyFor(index)];
        if (!parts && spec.size > 0)
          return {
            error: `TRANSFER_INTERRUPTED：文件 ${spec.name} 的字节未完整送达页面（暂存为空），请重新执行 set_files。`,
          };
        const total = (parts || []).reduce((sum, part) => sum + part.length, 0);
        if (total !== spec.size)
          return {
            error: `TRANSFER_CORRUPT：文件 ${spec.name} 字节数不符（期望 ${spec.size}，实得 ${total}），请重新执行 set_files。`,
          };
        const lastModified = spec.lastModified;
        files.push(
          new File((parts || []) as unknown as BlobPart[], spec.name, {
            type: spec.mime,
            ...(typeof lastModified === 'number' && Number.isFinite(lastModified) && lastModified > 0
              ? { lastModified }
              : {}),
          }),
        );
      }
      return { files };
    };

    // ── drop：纯拖拽区（目标没有可写的 file input）────────────────────
    if (action === 'drop') {
      const assembled = assembleFiles();
      if (assembled.error) return { error: assembled.error };
      const files = assembled.files!;
      const transfer = new DataTransfer();
      for (const file of files) transfer.items.add(file);
      // 真实拖放把文件从系统拖入页面时，drop 事件的 dropEffect 是 copy。
      try {
        (transfer as DataTransfer & { dropEffect?: string }).dropEffect = 'copy';
      } catch {
        /* 部分环境该属性只读：不影响携带 files 的拖放 */
      }
      const fire = (type: string) => {
        const init: DragEventInit = { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer };
        target.dispatchEvent(
          typeof DragEvent === 'function' ? new DragEvent(type, init) : new Event(type, init),
        );
      };
      // 与浏览器真实拖放同序：进入 → 悬停 → 释放。真实拖放在 drop 之后不会再给
      // 目标派发 dragleave（dragleave 只在离开元素或取消拖拽时出现）。
      fire('dragenter');
      fire('dragover');
      fire('drop');
      return {
        success: true,
        action,
        outcome: 'files_dropped',
        files: files.map((file) => ({ name: file.name, size: file.size })),
        message:
          `已向拖拽区派发携带 ${files.length} 个文件的拖放序列（dragenter/dragover/drop）。` +
          '拖放没有 input.files 可回读——业务接收请观察页面回显（上传进度/文件名）。',
      };
    }

    // ── commit：input.files 装载 + 回读校验 ─────────────────────────────
    const input =
      target.localName === 'input' && (target as HTMLInputElement).type === 'file'
        ? (target as HTMLInputElement)
        : null;
    if (!input)
      return {
        error:
          'INVALID_TARGET：装载落点不是 file input（页面可能已变化）。重新 browser_upload(action="scan") 获取上传控件凭证。',
      };
    if (specs.length > 1 && !input.multiple)
      return {
        error:
          'INVALID_TARGET：该 file input 不支持多选（multiple=false），但传入了多个文件；一次只装一个，或改选支持多选的控件。',
      };

    const assembled = assembleFiles();
    if (assembled.error) return { error: assembled.error };
    const files = assembled.files!;
    const transfer = new DataTransfer();
    for (const file of files) transfer.items.add(file);
    const readNames = (): Array<{ name: string; size: number }> =>
      input.files ? Array.from(input.files, (file) => ({ name: file.name, size: file.size })) : [];
    const sameAs = (actual: Array<{ name: string; size: number }>): boolean =>
      actual.length === files.length &&
      files.every((file, index) => actual[index]?.name === file.name && actual[index]?.size === file.size);

    try {
      input.files = transfer.files;
    } catch (error) {
      return {
        error:
          'ASSIGN_REJECTED：浏览器拒绝写入 input.files：' +
          String((error as Error)?.message ?? error).slice(0, 200),
      };
    }
    // 赋值是同步的：此刻 input.files 必须已经是我们的文件，否则一个事件都不派发。
    const assigned = readNames();
    if (!sameAs(assigned))
      return {
        error:
          'ASSIGN_REJECTED：赋值后 input.files 与期望不符（页面重置了控件或浏览器拒绝了写入），未派发任何事件：' +
          JSON.stringify(assigned).slice(0, 300),
      };
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

    // 事件后的回读只如实转述：页面在 change 处理器里读取并清空 input 是常见行为。
    const after = readNames();
    const readback = sameAs(after) ? 'matched' : after.length ? 'changed_by_page' : 'cleared_by_page';
    return {
      success: true,
      action,
      outcome: 'files_set',
      files: assigned,
      readback,
      message:
        `已装载 ${assigned.length} 个文件并派发 input/change 事件（注入通道，合成事件）。` +
        (readback === 'matched'
          ? 'input.files 回读一致。'
          : readback === 'cleared_by_page'
            ? '页面读取后已清空 input（常见行为）。'
            : '页面在处理时替换了 input 中的文件列表。') +
        '业务上是否接收请以页面回显为准（上传进度/文件名）。',
    };
  } finally {
    dropBuffers();
  }
}
