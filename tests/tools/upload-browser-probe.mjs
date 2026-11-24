/**
 * Real Chromium upload test: browser_upload scan → set_files across every target shape,
 * with trusted-event evidence from the page itself. No extension is loaded — the
 * tool bundle runs in Node against a chrome.* stand-in backed by raw CDP:
 *   - scripting.executeScript → Page.createIsolatedWorld + Runtime.evaluate per frame
 *     (same-origin frames on the page session; cross-site OOPIFs on their own session);
 *   - debugger.sendCommand / onEvent → the raw protocol socket;
 *   - downloads → writes the staged temp file to disk (download semantics themselves
 *     are covered by upload-staging-browser-probe.mjs in a real MV3 extension).
 *
 * 运行：node tests/tools/upload-browser-probe.mjs（或 npm run test:upload-browser）
 * 需要 TEXT_CHROMIUM_PATH 指向 Chromium，或本机装有 Chrome / Edge。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { pathToFileURL } from 'node:url';
import 'fake-indexeddb/auto';
import { browserBuildTarget } from '../../scripts/browser-build-target.mjs';

const bundle = path.resolve('node_modules/.cache/upload-browser-driver.mjs');
await build({
  entryPoints: ['tests/tools/upload-browser-entry.ts'],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: browserBuildTarget,
  logLevel: 'warning',
  loader: { '.css': 'empty', '.woff': 'empty', '.woff2': 'empty' },
  external: ['jsdom'],
  absWorkingDir: process.cwd(),
});

const executable = [
  process.env.TEXT_CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((p) => p && existsSync(p));
if (!executable) throw new Error('Set TEXT_CHROMIUM_PATH to a Chromium executable');
const root = mkdtempSync(path.join(tmpdir(), 'agentnexus-upload-probe-'));
const profile = path.join(root, 'profile');
const stagingRoot = path.join(root, 'downloads');
mkdirSync(stagingRoot, { recursive: true });
const child = spawn(
  executable,
  [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--window-size=1280,1600',
    // 跨站 iframe（OOPIF）：localhost 与 127.0.0.1 是两个站点；把 localhost 固定
    // 解析到 127.0.0.1，避免本机优先走 IPv6 导致连接被拒
    '--host-resolver-rules=MAP localhost 127.0.0.1',
    'about:blank',
  ],
  { windowsHide: true },
);

const page = (body) => `<!doctype html><meta charset="utf-8"><style>body{margin:0;font:14px sans-serif}.box{margin:6px;padding:8px;border:1px solid #ccc}[hidden]{display:none!important}</style>${body}`;
const WATCH = `
window.log = [];
const names = (list) => (list ? [...list].map((f) => f.name + ':' + f.size) : undefined);
const watch = (el, tag) => {
  for (const type of ['input', 'change'])
    el.addEventListener(type, (e) => log.push({ tag, type, trusted: e.isTrusted, files: names(e.target.files) }));
};`;
const mainHtml = page(`
<div class="box"><input type="file" id="vis" accept=".probe-vis"></div>
<div class="box"><div class="ant-upload ant-upload-drag" id="antdDrag"><span class="ant-upload-btn" role="button" id="antdBtn"><input type="file" id="antdUp" accept=".probe-antd" multiple style="display:none"><span class="ant-upload-drag-container">ANTD-HINT 点击或将文件拖拽到这里上传</span></span></div></div>
<div class="box"><div class="atsx-upload-drag-container" id="atsxBox" role="button" tabindex="0">ATSX-HINT 将你的简历拖拽至此处<button type="button" id="pickBtn">选择文件</button></div></div>
<div class="box"><div role="button" tabindex="0" id="lazyBtn">LAZY-HINT 添加附件</div><div id="lazyPanel" hidden></div></div>
<div class="box"><div class="dropzone" id="zone">ZONE-HINT 拖放文件到这里</div></div>
<div class="box"><open-upload id="openHost"></open-upload></div>
<div class="box"><closed-upload id="closedHost" role="button" tabindex="0" aria-label="CLOSED-HINT 上传附件"></closed-upload></div>
<div class="box"><closed-lazy id="closedLazy" role="button" tabindex="0" aria-label="CLOSEDLAZY-HINT 上传附件"></closed-lazy></div>
<div class="box"><label for="lblUp" id="lblLabel" style="display:inline-block;padding:8px;border:1px solid #999">LABEL-HINT 上传证件</label><input type="file" id="lblUp" accept=".probe-label" style="display:none"></div>
<div class="box"><iframe id="fr" src="/child" style="width:460px;height:120px;border:1px solid #999"></iframe></div>
<div class="box"><iframe id="oop" src="http://localhost:PORT/oop" style="width:300px;height:70px;border:1px solid #999"></iframe></div>
<script>
${WATCH}
watch(vis, 'vis'); watch(antdUp, 'antdUp'); watch(lblUp, 'lblUp');
// atsx 一类组件：点「选择文件」→ 创建 detached 的临时 input 并立刻打开选择器
// （rc-upload 的做法：这个 input 此前不在 DOM 里，任何扫描都看不到它）
pickBtn.addEventListener('click', (e) => {
  log.push({ tag: 'pickBtn', type: 'click', trusted: e.isTrusted });
  const input = document.createElement('input');
  input.type = 'file'; input.multiple = true;
  document.body.append(input); window.__atsxInput = input; watch(input, 'atsxTransient'); input.click();
});
// 懒创建：点击后在面板里挂出 input，但不主动打开选择器
lazyBtn.addEventListener('click', (e) => {
  log.push({ tag: 'lazyBtn', type: 'click', trusted: e.isTrusted });
  lazyPanel.hidden = false; lazyPanel.setAttribute('role', 'dialog');
  lazyPanel.innerHTML = '<input type="file" id="lazyUp" accept=".probe-lazy">';
  watch(lazyPanel.querySelector('#lazyUp'), 'lazyUp');
});
for (const type of ['dragenter', 'dragover', 'drop', 'dragleave'])
  zone.addEventListener(type, (e) => { e.preventDefault(); log.push({ tag: 'zone', type, trusted: e.isTrusted, files: e.dataTransfer ? names(e.dataTransfer.files) : undefined }); });
customElements.define('open-upload', class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="file" id="openUp" accept=".probe-open" style="display:none"><button type="button">OPEN-HINT 选择文件</button>';
    watch(root.querySelector('#openUp'), 'openUp');
  }
});
customElements.define('closed-upload', class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: 'closed' });
    root.innerHTML = '<input type="file" id="closedUp" accept=".probe-closed" style="display:none"><button type="button">选择文件</button>';
    watch(root.querySelector('#closedUp'), 'closedUp');
  }
});
// 封闭影子树 + 懒创建：点击后才把 input 挂进封闭影子树，且不打开选择器。
// 注入侧对封闭影子根是盲的，点击前后都看不到这个 input。
customElements.define('closed-lazy', class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: 'closed' });
    root.innerHTML = '<button type="button">选择文件</button>';
    this.addEventListener('click', (e) => {
      log.push({ tag: 'closedLazy', type: 'click', trusted: e.isTrusted });
      const input = document.createElement('input');
      input.type = 'file'; input.id = 'closedLazyUp'; input.accept = '.probe-closed-lazy';
      watch(input, 'closedLazyUp'); root.append(input);
    });
  }
});
</script>`);
const childHtml = page(`
<div class="upload-box">CHILD-HINT 上传附件<input type="file" id="childUp" accept=".probe-child" style="display:none"></div>
<iframe id="gc" src="/grandchild" style="width:300px;height:50px;border:0"></iframe>
<script>${WATCH} watch(childUp, 'childUp');</script>`);
const grandchildHtml = page(`<input type="file" id="gcUp" accept=".probe-gc" multiple style="display:none"><script>${WATCH} watch(gcUp, 'gcUp');</script>`);
const oopHtml = page(`<input type="file" id="oopUp" accept=".probe-oop" style="display:none"><script>${WATCH} watch(oopUp, 'oopUp');</script>`);

const server = createServer((req, res) => {
  const body =
    req.url === '/child' ? childHtml
    : req.url === '/grandchild' ? grandchildHtml
    : req.url === '/oop' ? oopHtml
    : mainHtml.replace('PORT', String(server.address().port));
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(body);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const topUrl = `http://127.0.0.1:${server.address().port}/`;
const TAB = 71;
const EXTENSION_ID = 'agentnexus-upload-probe';
const CHAT = 'upload-probe-chat';

const eventListeners = [];
const interceptLog = [];
let mouseEvents = 0;
let socket;
let driver;
let oopSessionId;
try {
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chromium startup timeout')), 15000);
    child.once('error', reject);
    child.stderr.on('data', (chunk) => {
      const match = String(chunk).match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once('exit', (code) => reject(new Error(`Chromium exited: ${code}`)));
  });
  const base = String(wsUrl).replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*/, '');
  const target = await (
    await fetch(`${base}/json/new?${encodeURIComponent(topUrl)}`, { method: 'PUT' })
  ).json();
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  socket.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    if (msg.method) {
      eventListeners.forEach((f) => f({ tabId: TAB }, msg.method, msg.params));
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
    else p.resolve(msg.result);
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timeout`));
      }, 15000);
      if (method === 'Page.setInterceptFileChooserDialog') interceptLog.push(params);
      if (method === 'Input.dispatchMouseEvent') mouseEvents++;
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  const evaluate = async (expression, sessionId) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  await send('Page.enable');
  await send('Page.navigate', { url: topUrl });
  await evaluate(
    'new Promise(r=>document.readyState==="complete"?r():addEventListener("load",r,{once:true}))',
  );
  // 等两级同源 iframe 与跨站 iframe 都加载完
  for (let i = 0; i < 60; i++) {
    const ready = await evaluate(`(() => {
      const gc = document.getElementById('fr')?.contentDocument?.getElementById('gc');
      return !!document.getElementById('vis') && !!gc && !!gc.contentDocument?.getElementById('gcUp');
    })()`);
    if (ready) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  await send('Page.bringToFront');
  await new Promise((r) => setTimeout(r, 300));

  // ── frame 登记表：扩展 frameId → CDP frame（同源在页面会话；跨站在独立会话）──
  const frames = new Map();
  const tree = await send('Page.getFrameTree');
  const visit = (node, parentId) => {
    const frameId = frames.size;
    frames.set(frameId, { cdpId: node.frame.id, url: node.frame.url, parentId });
    (node.childFrames || []).forEach((childNode) => visit(childNode, frameId));
  };
  visit(tree.frameTree, -1);
  const { targetInfos } = await send('Target.getTargets');
  for (const info of targetInfos.filter((item) => item.type === 'iframe')) {
    if ([...frames.values()].some((frame) => frame.cdpId === info.targetId)) continue;
    const { sessionId } = await send('Target.attachToTarget', { targetId: info.targetId, flatten: true });
    frames.set(frames.size, { cdpId: info.targetId, sessionId, url: info.url, parentId: 0 });
    if (info.url.includes('localhost')) oopSessionId = sessionId;
  }
  const oopFrameId = [...frames.entries()].find(([, frame]) => frame.sessionId && frame.url.includes('localhost'))?.[0];
  assert.notEqual(oopFrameId, undefined, 'cross-site iframe is registered as its own frame');
  const worlds = new Map();
  const worldOf = async (frameId) => {
    if (worlds.has(frameId)) return worlds.get(frameId);
    const frame = frames.get(frameId);
    const { executionContextId } = await send(
      'Page.createIsolatedWorld',
      { frameId: frame.cdpId, worldName: 'agentnexus-upload-probe' },
      frame.sessionId,
    );
    worlds.set(frameId, executionContextId);
    return executionContextId;
  };

  // ── chrome.* 替身 ──
  const downloads = new Map();
  let nextDownloadId = 1;
  globalThis.chrome = {
    runtime: {
      id: EXTENSION_ID,
      getManifest: () => ({ manifest_version: 3 }),
      getPlatformInfo: async () => ({ os: process.platform === 'darwin' ? 'mac' : 'win' }),
      getURL: (file) => `chrome-extension://${EXTENSION_ID}/${file}`,
    },
    tabs: {
      query: async () => [{ id: TAB, url: topUrl, windowId: 1, status: 'complete' }],
      get: async (tabId) => {
        if (tabId !== TAB) throw new Error(`No tab with id: ${tabId}.`);
        return { id: TAB, url: topUrl, windowId: 1, status: 'complete' };
      },
      update: async () => ({ id: TAB, url: topUrl }),
    },
    windows: { update: async () => ({ id: 1 }) },
    webNavigation: {
      getAllFrames: async () => [...frames.entries()].map(([frameId, frame]) => ({ frameId, parentFrameId: frame.parentId, url: frame.url })),
    },
    scripting: {
      executeScript: async ({ func, args = [], target, world }) => {
        assert.equal(world, 'ISOLATED');
        const ids = target.allFrames ? [...frames.keys()] : (target.frameIds ?? []);
        const rows = [];
        for (const frameId of ids) {
          const frame = frames.get(frameId);
          if (!frame) continue;
          const contextId = await worldOf(frameId);
          const result = await send(
            'Runtime.evaluate',
            { expression: `(${func.toString()})(...${JSON.stringify(args)})`, contextId, returnByValue: true, awaitPromise: true },
            frame.sessionId,
          );
          if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
          rows.push({ frameId, result: result.result.value });
        }
        return rows;
      },
    },
    debugger: {
      attach: async () => undefined,
      detach: async () => undefined,
      onEvent: { addListener: (f) => eventListeners.push(f), removeListener: (f) => eventListeners.splice(eventListeners.indexOf(f), 1) },
      onDetach: { addListener: () => undefined, removeListener: () => undefined },
      sendCommand: (_target, method, params) => send(method, params),
    },
    downloads: {
      // 字节交付在探针里只有 data URL 一条路（没有离屏文档）：照浏览器的行为把文件落盘
      download: async ({ url, filename }) => {
        assert.match(url, /^data:application\/octet-stream;base64,/, 'staged through an octet-stream data URL');
        const full = path.join(stagingRoot, ...filename.split('/'));
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
        const id = nextDownloadId++;
        downloads.set(id, { id, state: 'complete', filename: full, danger: 'safe', exists: true, byExtensionId: EXTENSION_ID });
        return id;
      },
      search: async (query) =>
        [...downloads.values()].filter(
          (item) =>
            (query.id === undefined || item.id === query.id) &&
            (query.filenameRegex === undefined || new RegExp(query.filenameRegex).test(item.filename)),
        ),
      removeFile: async (id) => {
        const item = downloads.get(id);
        if (!item) throw new Error('Invalid downloadId');
        rmSync(item.filename, { force: true });
      },
      erase: async ({ id }) => {
        if (!downloads.delete(id)) throw new Error('Invalid downloadId');
      },
      cancel: async () => undefined,
    },
  };

  const driver = (await import(pathToFileURL(bundle).href));
  const tool = new driver.BrowserUploadTool();
  const { chatDatabase } = driver;
  const RESUME = new TextEncoder().encode('RESUME-BYTES');
  const PHOTO = new TextEncoder().encode('PHOTO');
  const CV = new TextEncoder().encode('简历字节');
  await chatDatabase.createSession({
    chatId: CHAT, title: 'upload probe', createdAt: 1, updatedAt: 1,
    messageCount: 0, lastMessagePreview: '', agentName: '',
  });
  await chatDatabase.updateWorkspace(CHAT, () => ({
    snapshot: {
      revision: crypto.randomUUID(),
      entries: [
        { path: 'inputs', blob: null },
        { path: 'inputs/resume.pdf', blob: new Blob([RESUME], { type: 'application/pdf' }), mode: 0o644, mtime: 1_700_000_000_000 },
        { path: 'inputs/photo.png', blob: new Blob([PHOTO], { type: 'image/png' }), mode: 0o644, mtime: 1_700_000_001_000 },
        { path: 'inputs/简历-张三.docx', blob: new Blob([CV], { type: 'application/octet-stream' }), mode: 0o644, mtime: 1_700_000_002_000 },
      ],
    },
  }));
  const context = { chatId: CHAT };

  const ok = (r, label) => {
    assert.equal(r.success, true, `${label}: ${r.error}`);
    return r.data;
  };
  const mainLog = () => evaluate('window.log.splice(0)');
  const childLog = () => evaluate('document.getElementById("fr").contentWindow.log.splice(0)');
  const grandchildLog = () => evaluate('document.getElementById("fr").contentDocument.getElementById("gc").contentWindow.log.splice(0)');
  const oopLog = () => evaluate('window.log.splice(0)', oopSessionId);
  const stagedLeftovers = () => readdirSync(stagingRoot, { recursive: true }).filter((name) => /resume\.pdf|photo\.png|简历/.test(String(name)));
  const load = (paths, elementId, extra = {}) =>
    tool.execute({ action: 'set_files', elementId, paths, description: '探针：装载文件', ...extra }, context);
  const expectedTrusted = (entries, tag, files) => {
    const input = entries.find((entry) => entry.tag === tag && entry.type === 'input');
    const change = entries.find((entry) => entry.tag === tag && entry.type === 'change');
    assert.ok(input && change, `${tag}: browser dispatched input + change: ${JSON.stringify(entries)}`);
    assert.equal(input.trusted, true, `${tag}: input event is trusted`);
    assert.equal(change.trusted, true, `${tag}: change event is trusted`);
    assert.deepEqual(change.files, files, `${tag}: files seen by the page`);
  };
  let lastScan;
  const scan = async () => {
    lastScan = ok(await tool.execute({ action: 'scan' }, context), 'scan');
    return lastScan;
  };
  const rowByAccept = async (accept) => {
    await scan();
    const row = lastScan.details.find((detail) => detail.accept === accept);
    assert.ok(row, `missing scan row with accept=${accept}: ${JSON.stringify(lastScan.elements)}`);
    return row;
  };
  const rowByText = async (text) => {
    await scan();
    const line = String(lastScan.elements).split('\n').find((candidate) => candidate.includes(text));
    assert.ok(line, `missing scan row containing ${text}: ${JSON.stringify(lastScan.elements)}`);
    const [elementId] = line.match(/anx:\d+:[a-f0-9-]+:\d+/);
    return { elementId, frameId: Number(line.match(/frame=(\d+)/)[1]), line };
  };

  // ── scan：一处上传面一行，跨 frame（含开放影子树；封闭影子树只有宿主可见）──
  await scan();
  assert.equal(lastScan.totalElements, 12, `one row per upload surface: ${JSON.stringify(lastScan.elements)}`);
  const types = (text) => String(lastScan.elements).split('\n').filter((line) => line.includes(text));
  assert.equal(types('accept=.probe-antd').length, 1, 'antd: the drag container, its role=button shell and the inner input collapse into one row');
  assert.ok(types('ANTD-HINT').length === 1 && /accept=\.probe-antd/.test(types('ANTD-HINT')[0]), 'antd: the hidden input row carries the text the user actually sees');
  assert.equal(types('ATSX-HINT').length, 1, 'atsx: the drag container with an embedded button is one row');
  assert.match(types('ATSX-HINT')[0], /\[upload_button\]/);
  assert.equal(types('选择文件').length, 1, 'embedded 选择文件 buttons never create their own rows (only the open-shadow input row carries that text)');
  assert.match(types('ZONE-HINT')[0], /\[upload_dropzone\]/, 'pure drop zone is a dropzone row');
  assert.match(types('accept=.probe-open')[0], /\[input_file\]/, 'input inside an open shadow root is listed');
  assert.match(types('CLOSED-HINT')[0], /\[upload_button\]/, 'closed shadow host is listed as an activatable surface');
  assert.match(types('CLOSEDLAZY-HINT')[0], /\[upload_button\]/, 'closed shadow host that mounts its input lazily is listed too');
  assert.ok(types('accept=.probe-child')[0].endsWith('frame=1'), 'same-origin child frame row carries its frame id');
  assert.ok(types('accept=.probe-gc')[0].endsWith('frame=2'), 'nested grandchild frame row carries its frame id');
  assert.ok(types('accept=.probe-oop')[0].endsWith(`frame=${oopFrameId}`), 'cross-site (out-of-process) frame row carries its frame id');
  assert.match(types('LAZY-HINT')[0], /\[upload_button\]/);

  // ── 1. 可见 input：原生直达 ──
  {
    const row = await rowByAccept('.probe-vis');
    const result = ok(await load(['inputs/resume.pdf'], row.elementId), 'vis');
    assert.equal(result.method, 'native');
    assert.equal(result.outcome, 'files_set');
    assert.equal(result.readback, 'matched');
    assert.deepEqual(result.files.map((file) => [file.name, file.size]), [['resume.pdf', RESUME.length]]);
    expectedTrusted(await mainLog(), 'vis', ['resume.pdf:12']);
    assert.deepEqual(stagedLeftovers(), [], 'temp file removed after the load');
  }
  // ── 2. 隐藏 input（antd Dragger 形态）+ 多文件：原生直达，无点击 ──
  {
    const before = interceptLog.length;
    const row = await rowByAccept('.probe-antd');
    const result = ok(await load(['inputs/resume.pdf', 'inputs/photo.png'], row.elementId), 'antd');
    assert.equal(result.method, 'native');
    assert.deepEqual(result.files.map((file) => file.name), ['resume.pdf', 'photo.png']);
    expectedTrusted(await mainLog(), 'antdUp', ['resume.pdf:12', 'photo.png:5']);
    assert.equal(interceptLog.length, before, 'direct loads never touch the file chooser interception');
  }
  // ── 3. 隐藏 input + 可见 label：仍是直达（label 只是备用激活面）──
  {
    const row = await rowByAccept('.probe-label');
    const result = ok(await load(['inputs/简历-张三.docx'], row.elementId), 'label');
    assert.equal(result.method, 'native');
    expectedTrusted(await mainLog(), 'lblUp', ['简历-张三.docx:12']);
    assert.equal(await evaluate('document.getElementById("lblUp").files[0].name'), '简历-张三.docx', 'file name is preserved verbatim (Chinese, hyphen)');
  }
  // ── 4. 按钮壳：可信点击 → 页面自己打开选择器（detached 的临时 input）→ 原生代填 ──
  {
    const row = await rowByText('ATSX-HINT');
    const before = interceptLog.length;
    const result = ok(await load(['inputs/resume.pdf', 'inputs/photo.png'], row.elementId), 'atsx');
    assert.equal(result.method, 'native');
    assert.equal(result.target.induced, true);
    const entries = await mainLog();
    assert.equal(entries.find((entry) => entry.tag === 'pickBtn')?.trusted, true, 'the 选择文件 click is a trusted user-like click');
    expectedTrusted(entries, 'atsxTransient', ['resume.pdf:12', 'photo.png:5']);
    assert.ok(interceptLog.slice(before).some((params) => params.enabled === true), 'chooser interception is armed while inducing');
    assert.equal(interceptLog.at(-1)?.enabled, false, 'and disarmed afterwards');
    await evaluate('window.__atsxInput && window.__atsxInput.remove()');
  }
  // ── 5. 懒创建：点击后面板里才挂出 input（不打开选择器）→ 差分认领 → 原生直达 ──
  {
    const row = await rowByText('LAZY-HINT');
    const result = ok(await load(['inputs/resume.pdf'], row.elementId), 'lazy');
    assert.equal(result.method, 'native');
    const entries = await mainLog();
    assert.equal(entries.find((entry) => entry.tag === 'lazyBtn')?.trusted, true);
    expectedTrusted(entries, 'lazyUp', ['resume.pdf:12']);
    assert.equal(interceptLog.at(-1)?.enabled, false);
    await evaluate('lazyPanel.hidden = true; lazyPanel.innerHTML = ""');
  }
  // ── 6. 纯拖放面：只有注入通道（合成事件）──
  {
    const row = await rowByText('ZONE-HINT');
    const result = ok(await load(['inputs/photo.png'], row.elementId), 'zone');
    assert.equal(result.outcome, 'files_dropped');
    assert.equal(result.method, 'injected');
    const entries = await mainLog();
    assert.deepEqual(
      entries.map((entry) => entry.type),
      ['dragenter', 'dragover', 'drop'],
      'real drag order: enter → over → drop (no dragleave after drop)',
    );
    assert.ok(entries.every((entry) => entry.trusted === false), 'drop events are synthetic');
    assert.deepEqual(entries.at(-1).files, ['photo.png:5'], 'the drop carries the file');
    assert.deepEqual(stagedLeftovers(), [], 'no temp file is written for a drop-only surface');
  }
  // ── 7. 开放影子树里的 input：跨影子根定位路径 → 原生直达 ──
  {
    const row = await rowByAccept('.probe-open');
    const result = ok(await load(['inputs/resume.pdf'], row.elementId), 'open shadow');
    assert.equal(result.method, 'native');
    expectedTrusted(await mainLog(), 'openUp', ['resume.pdf:12']);
  }
  // ── 8. 封闭影子树里的 input（注入侧看不见）：CDP 深搜 → 原生装载，无需点击 ──
  {
    const row = await rowByText('CLOSED-HINT');
    const clicksBefore = mouseEvents;
    const result = ok(await load(['inputs/resume.pdf'], row.elementId), 'closed shadow');
    assert.equal(result.method, 'native');
    assert.equal(result.target.induced, false, 'no click was needed: the input was already in the DOM');
    expectedTrusted(await mainLog(), 'closedUp', ['resume.pdf:12']);
    assert.equal(mouseEvents, clicksBefore, 'no mouse event was dispatched');
    assert.equal(interceptLog.at(-1)?.enabled, false);
  }
  // ── 8b. 封闭影子树 + 懒创建：点击后 input 才出现在封闭影子树里（注入侧看不到）──
  {
    const row = await rowByText('CLOSEDLAZY-HINT');
    const result = ok(await load(['inputs/resume.pdf'], row.elementId), 'closed lazy');
    assert.equal(result.method, 'native');
    assert.equal(result.target.induced, true);
    const entries = await mainLog();
    assert.equal(entries.find((entry) => entry.tag === 'closedLazy')?.trusted, true, 'the host was activated by a trusted click');
    expectedTrusted(entries, 'closedLazyUp', ['resume.pdf:12']);
    assert.equal(interceptLog.at(-1)?.enabled, false);
    assert.deepEqual(stagedLeftovers(), []);
  }
  // ── 9 / 10. 同源子 frame 与孙 frame：URL 链映射 + DOM.getFrameOwner → 原生直达 ──
  {
    const row = await rowByAccept('.probe-child');
    assert.equal(row.frameId, 1);
    const result = ok(await load(['inputs/resume.pdf'], row.elementId), 'child frame');
    assert.equal(result.method, 'native');
    expectedTrusted(await childLog(), 'childUp', ['resume.pdf:12']);
  }
  {
    const row = await rowByAccept('.probe-gc');
    const result = ok(await load(['inputs/resume.pdf', 'inputs/photo.png'], row.elementId), 'grandchild frame');
    assert.equal(result.method, 'native');
    expectedTrusted(await grandchildLog(), 'gcUp', ['resume.pdf:12', 'photo.png:5']);
  }
  // ── 11. 跨站 iframe（跨进程 frame）：调试会话触达不到 → 如实回退注入 ──
  {
    const row = await rowByAccept('.probe-oop');
    const result = ok(await load(['inputs/resume.pdf'], row.elementId), 'oopif');
    assert.equal(result.method, 'injected');
    assert.match(String(result.nativeFallbackReason), /FRAME_UNREACHABLE/, 'the reason for falling back is reported');
    const entries = await oopLog();
    assert.deepEqual(entries.map((entry) => [entry.type, entry.trusted]), [['input', false], ['change', false]], 'synthetic events in the out-of-process frame');
    assert.deepEqual(entries.at(-1).files, ['resume.pdf:12']);
    assert.deepEqual(stagedLeftovers(), [], 'the staged temp file of the failed native attempt is cleaned up');
  }
  // ── 12. 隐私敏感（confirm=true）：只在内存里传递 ──
  {
    const row = await rowByAccept('.probe-vis');
    const result = ok(await load(['inputs/resume.pdf'], row.elementId, { confirm: true }), 'sensitive');
    assert.equal(result.method, 'injected');
    assert.match(String(result.nativeFallbackReason), /PRIVACY_NO_DISK/);
    const entries = await mainLog();
    assert.ok(entries.every((entry) => entry.trusted === false), 'synthetic events when the file must not touch the disk');
    assert.deepEqual(stagedLeftovers(), []);
  }
  // ── 13. 失败定性：不重试、不误报 ──
  {
    const row = await rowByAccept('.probe-vis');
    const tooMany = await load(['inputs/resume.pdf', 'inputs/photo.png'], row.elementId);
    assert.equal(tooMany.success, false);
    assert.match(tooMany.error, /INVALID_TARGET/);
    assert.equal(tooMany.data.outcome, 'not_dispatched');
    await mainLog();
    const missing = await load(['inputs/absent.pdf'], row.elementId);
    assert.equal(missing.success, false);
    assert.match(missing.error, /FILE_NOT_FOUND/);
    assert.equal(missing.data.phase ?? missing.data.cause.phase, 'workspace');
    const stale = await load(['inputs/resume.pdf'], row.elementId.replace(/:\d+$/, ':999999'));
    assert.equal(stale.success, false);
    assert.match(stale.error, /STALE_ELEMENT|FRAME_NOT_RESOLVED/);
    assert.equal(stale.data.outcome, 'not_dispatched');
    assert.deepEqual(stagedLeftovers(), []);
  }
  assert.ok(interceptLog.length === 0 || interceptLog.at(-1)?.enabled === false, 'file chooser interception never stays armed');
  console.log(
    '[upload-browser] scan (frames, shadow DOM, one row per surface), native direct (visible / hidden / multi / Chinese names / open+closed shadow / child+grandchild frames), trusted-click induction via chooser interception, lazy-input diff, drop fallback, OOPIF injection fallback, sensitive no-disk mode and failure classification passed in real Chromium.',
  );
} finally {
  try {
    if (driver) await driver.cdpSession.detachAll();
  } catch {
    /* session already gone */
  }
  try {
    socket?.close();
  } catch {
    /* already closed */
  }
  child.kill();
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => setTimeout(resolve, 500));
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* temp dir cleanup is best-effort on Windows */
  }
}
