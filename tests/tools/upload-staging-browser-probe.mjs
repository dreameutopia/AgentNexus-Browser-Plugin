/**
 * Real MV3 extension test for the upload staging layer. Loads a throwaway extension
 * built from the REAL staging module (tools/browser/upload-staging.ts) and the REAL
 * offscreen host (upload-staging-host.ts), then drives the service worker over CDP:
 *
 *   service worker (no URL.createObjectURL, no Worker)
 *     ── BroadcastChannel (Blob) ──▶ offscreen document ──▶ blob: URL
 *     ◀── url ──
 *     ── chrome.downloads.download({ url }) ──▶ temp file on disk ──▶ cleanup
 *
 * It pins the browser facts the staging module depends on:
 *   - service workers really lack URL.createObjectURL / Worker (hence the offscreen hop);
 *   - the staged file keeps the workspace file name verbatim (Chinese, spaces,
 *     parentheses, hyphens, multi-part extensions) because the Blob is octet-stream;
 *   - names chrome.downloads refuses are refused up front without creating anything;
 *   - a stale copy from an interrupted earlier run does not become "name (1).ext";
 *   - cleanup removes the file and the download-history entry;
 *   - with "ask where to save each file" enabled, staging fails fast with a
 *     diagnosable code instead of leaving a Save dialog on screen.
 *
 * 运行：node tests/tools/upload-staging-browser-probe.mjs（或 npm run test:upload-staging-browser）
 * 需要 TEXT_CHROMIUM_PATH 指向 Chromium，或本机装有 Chrome / Edge。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';

const executable = [
  process.env.TEXT_CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((p) => p && existsSync(p));
if (!executable) throw new Error('Set TEXT_CHROMIUM_PATH to a Chromium executable');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const STAGING_DIR = 'agentnexus-upload';

/** 把探针入口连同真实的产品模块打成扩展可加载的脚本。 */
async function buildExtension(extDir) {
  const common = {
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'chrome120',
    logLevel: 'warning',
    absWorkingDir: process.cwd(),
    loader: { '.css': 'empty', '.woff': 'empty', '.woff2': 'empty', '.ttf': 'empty', '.otf': 'empty', '.eot': 'empty' },
    define: { 'import.meta.env': '{"DEV":false,"PROD":true,"MODE":"production"}', 'import.meta.hot': 'undefined' },
  };
  await esbuild.build({ ...common, entryPoints: ['tests/tools/upload-staging-extension/sw.ts'], outfile: path.join(extDir, 'sw.js') });
  await esbuild.build({ ...common, entryPoints: ['tests/tools/upload-staging-extension/offscreen.ts'], outfile: path.join(extDir, 'offscreen.js') });
}

async function runProbe({ promptForDownload }) {
  const root = mkdtempSync(path.join(tmpdir(), 'agentnexus-upload-staging-probe-'));
  const profile = path.join(root, 'profile');
  const extDir = path.join(root, 'extension');
  const downloadsDir = path.join(root, 'downloads');
  mkdirSync(path.join(profile, 'Default'), { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });
  mkdirSync(extDir, { recursive: true });
  await buildExtension(extDir);
  writeFileSync(
    path.join(extDir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'AgentNexus upload staging probe',
      version: '1.0.0',
      permissions: ['downloads', 'offscreen'],
      background: { service_worker: 'sw.js' },
    }),
  );
  // ensureOffscreenHost 固定加载这个文档名的共享宿主；探针扩展只装上传暂存这一项能力
  writeFileSync(path.join(extDir, 'screen-share-offscreen.html'), '<!doctype html><script src="offscreen.js"></script>');
  // 下载目录与「下载前询问」设置都落在一次性 profile 里，不碰用户真实的下载目录与设置
  writeFileSync(
    path.join(profile, 'Default', 'Preferences'),
    JSON.stringify({
      download: { default_directory: downloadsDir, prompt_for_download: promptForDownload, directory_upgrade: true },
      savefile: { default_directory: downloadsDir },
    }),
  );
  const child = spawn(
    executable,
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--enable-unsafe-extension-debugging',
      'about:blank',
    ],
    { windowsHide: true },
  );
  let socket;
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
    socket = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let seq = 0;
    const pending = new Map();
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
    });
    const send = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout`)); }, 120000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    const loaded = await send('Extensions.loadUnpacked', { path: extDir });
    // service worker 随扩展安装启动；它空闲 30 秒会被回收，所以先拿到会话再连续调用
    let workerSession;
    for (let attempt = 0; attempt < 80 && !workerSession; attempt++) {
      const { targetInfos } = await send('Target.getTargets');
      const worker = targetInfos.find((info) => info.type === 'service_worker' && info.url.endsWith('/sw.js') && info.url.includes(loaded.id));
      if (worker) workerSession = (await send('Target.attachToTarget', { targetId: worker.targetId, flatten: true })).sessionId;
      else await sleep(150);
    }
    assert.ok(workerSession, 'the probe extension service worker is running');
    const call = async (body) => {
      const reply = await send('Runtime.evaluate', { expression: `(${body})`, awaitPromise: true, returnByValue: true }, workerSession);
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || JSON.stringify(reply.exceptionDetails));
      return reply.result.value;
    };
    const stage = (name, content = '', size = 0, waitMs = 45000) =>
      call(`__anxProbeStage(${JSON.stringify(name)}, ${size}, ${JSON.stringify(content)}, ${waitMs})`);
    const cleanup = (downloadId) => call(`__anxProbeCleanup(${downloadId})`);
    const history = () => call('__anxProbeHistory()');
    const stagingPath = (name) => path.join(downloadsDir, STAGING_DIR, name);
    const stagedFiles = () => {
      const dir = path.join(downloadsDir, STAGING_DIR);
      return existsSync(dir) ? readdirSync(dir) : [];
    };
    const expectClean = async (label) => {
      assert.deepEqual(stagedFiles(), [], `${label}: no temp file left on disk`);
      assert.deepEqual(await history(), [], `${label}: no download-history entry left`);
    };

    if (promptForDownload) {
      const result = await stage('resume.pdf', 'PDF');
      assert.equal(result.ok, false, 'staging must not succeed behind a Save dialog');
      assert.equal(result.code, 'STAGING_PROMPT_LIKELY', JSON.stringify(result));
      assert.match(result.reason, /询问/, 'the reason tells the user which browser setting to turn off');
      await expectClean('prompt setting');
      console.log(`[upload-staging-browser] prompt_for_download=true → ${result.code}; nothing left behind.`);
      return;
    }

    // ── 运行环境：证明确实在真实的 MV3 service worker 里 ──
    const capabilities = await call('__anxProbeCapabilities()');
    assert.equal(capabilities.createObjectURL, 'undefined', 'service workers have no URL.createObjectURL (why the offscreen hop exists)');
    assert.equal(capabilities.worker, 'undefined', 'service workers cannot spawn Worker');
    assert.equal(capabilities.broadcastChannel, 'function');
    assert.equal(capabilities.offscreen, 'object');

    // ── 基本通路：offscreen blob URL → 真实下载 → 绝对路径 ──
    const basic = await stage('resume.pdf', 'PDF-CONTENT');
    assert.equal(basic.ok, true, JSON.stringify(basic));
    assert.equal(basic.route, 'offscreen-blob', 'bytes are handed over through the offscreen document, not a data URL');
    assert.equal(basic.temp.path, stagingPath('resume.pdf'), 'the absolute path is returned for DOM.setFileInputFiles');
    assert.equal(readFileSync(basic.temp.path, 'utf8'), 'PDF-CONTENT', 'the staged bytes equal the source bytes');
    assert.ok((await history()).some((item) => item.id === basic.temp.downloadId), 'the download item exists while staging');
    await cleanup(basic.temp.downloadId);
    assert.equal(existsSync(basic.temp.path), false, 'cleanup deletes the file');
    await expectClean('basic');

    // ── 文件名逐字符保留（网站看到的就是这个名字）──
    for (const name of ['中文 简历-张三 (1).docx', 'my-report_v2.final.tar.gz', 'with;semi=&amp.xml', 'emoji 📄.pdf', 'no-extension', 'empty.pdf']) {
      const result = await stage(name, name === 'empty.pdf' ? '' : 'X');
      assert.equal(result.ok, true, `${name}: ${JSON.stringify(result)}`);
      assert.equal(path.basename(result.temp.path), name, `${name}: staged verbatim`);
      await cleanup(result.temp.downloadId);
      await expectClean(name);
    }

    // ── 超过 data URL 回退上限的文件也走这条路 ──
    const big = await stage('big.bin', '', 20 * 1024 * 1024, 60000);
    assert.equal(big.ok, true, JSON.stringify(big));
    assert.equal(big.route, 'offscreen-blob');
    assert.equal(statSync(big.temp.path).size, 20 * 1024 * 1024);
    await cleanup(big.temp.downloadId);
    await expectClean('big');

    // ── 上次异常中断留下的同名旧文件：被清理后原名落盘，而不是变成 "same (1).pdf" ──
    const first = await stage('same.pdf', 'ONE');
    assert.equal(first.ok, true, JSON.stringify(first));
    const second = await stage('same.pdf', 'TWO');
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.temp.path, first.temp.path, 'the staged name is unchanged');
    assert.equal(readFileSync(second.temp.path, 'utf8'), 'TWO');
    assert.ok(!(await history()).some((item) => item.id === first.temp.downloadId), 'the stale download entry is erased');
    await cleanup(second.temp.downloadId);
    await expectClean('stale copy');

    // ── 浏览器会拒绝的名字：提前拒绝，不产生任何下载 ──
    for (const name of ['CON.pdf', '.hidden.pdf', 'a:b?.pdf', 'trailing.', 'name ', 'x.lnk']) {
      const result = await stage(name, 'X');
      assert.equal(result.ok, false, `${JSON.stringify(name)} must be refused`);
      assert.equal(result.code, 'FILE_NAME_UNSTAGEABLE', JSON.stringify(name));
      assert.ok(typeof result.reason === 'string' && result.reason.length > 0, 'the reason explains why');
      await expectClean(name);
    }
    console.log(
      '[upload-staging-browser] real MV3 extension: offscreen blob URL staging (verbatim names, 20MB, stale-copy recovery), up-front refusal of unstaged names, cleanup of file + history passed.',
    );
  } finally {
    try { socket?.close(); } catch { /* already closed */ }
    child.kill();
    await sleep(1200);
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(root, { recursive: true, force: true }); break; } catch { await sleep(500); }
    }
  }
}

await runProbe({ promptForDownload: false });
await runProbe({ promptForDownload: true });
