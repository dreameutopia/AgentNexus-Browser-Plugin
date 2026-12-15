/** Mount the actual compiled script-setup component. A source-order string test
 * would miss TDZ failures introduced by future watcher dependencies. */
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse, compileScript } from '@vue/compiler-sfc';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const browserWindowPicker = spawnSync(process.execPath, [path.resolve('tests/chat-ui/browser-window-picker.test.mjs')], { stdio: 'inherit' });
assert.equal(browserWindowPicker.status, 0, 'Beta browser window picker regression');

const elementCaptureWindow = spawnSync(process.execPath, [path.resolve('tests/chat-ui/element-capture-window.test.mjs')], { stdio: 'inherit' });
assert.equal(elementCaptureWindow.status, 0, 'Element capture operation-window targeting regression');

const greetingPythonTag = spawnSync(process.execPath, [path.resolve('tests/chat-ui/greeting-python-tag.test.mjs')], { stdio: 'inherit' });
assert.equal(greetingPythonTag.status, 0, 'Welcome Python install tag regression');

const file=path.resolve('entrypoints/sidepanel/components/chat/ChatMessageList.vue');
const {descriptor}=parse(readFileSync(file,'utf8'),{filename:file});
const script=compileScript(descriptor,{id:'chat-list-regression'});
const output=path.resolve('node_modules/.cache/chat-list-regression.mjs');
mkdirSync(path.dirname(output),{recursive:true});
await build({stdin:{contents:script.content,loader:'ts',resolveDir:path.dirname(file)},outfile:output,
  bundle:true,platform:'node',format:'esm',external:['vue'],loader:{'.css':'empty'},plugins:[{
    name:'unrelated-view-stubs',setup(api){
      api.onResolve({filter:/\.vue$|@\/utils\/i18n(?:\/core)?$|utils\/chat\/(diagram|chart|agent-image)-renderer$/},args=>({path:args.path,namespace:'ui-stub'}));
      api.onLoad({filter:/.*/,namespace:'ui-stub'},args=>({contents:args.path.endsWith('.vue')?'export default {};':args.path.startsWith('@/utils/i18n')?'export const t=key=>key;':'export const installDiagramRenderer=()=>{};export const processDiagrams=()=>{};export const installChartRenderer=()=>{};export const processCharts=()=>{};export const installAgentImageRenderer=()=>{};export const processAgentImages=()=>{};export const AGENT_IMAGE_OPEN_EVENT="agentnexus:agent-image-open";'}));
    },
  }]});
const dom=new JSDOM('<div id="app"></div>',{url:'https://example.test/'});
for(const key of ['window','document','Element','HTMLElement','SVGElement','Node','MutationObserver'])globalThis[key]=dom.window[key];
const {createApp,h,nextTick,reactive}=await import('vue');
const {default:component}=await import(pathToFileURL(output).href);
const props=reactive({messages:[],showChatMode:true,isAiResponding:false});
const errors=[];
const app=createApp({...component,render(){return h('div');}},props);
app.config.errorHandler=error=>errors.push(error);
try{
  const instance=app.mount('#app');
  assert.deepEqual(errors,[],'Initial setup/watch source evaluation must not throw');
  props.messages.push({id:'one',content:'first'},{id:'one',content:'duplicate'},{id:'ignored',content:'hidden',isIgnore:true},{content:'without id'});
  props.isAiResponding=true;
  await nextTick();
  const messages=instance.$.setupState.filteredMessages;
  assert.equal(messages.length,2);assert.equal(messages[0].content,'first');
  props.messages[0].content+=' streamed token';
  await nextTick();assert.deepEqual(errors,[],'Streaming updates must not recreate the initialization error');
  console.log('[chat-ui] Actual ChatMessageList script setup, initial watcher evaluation, filtering and streaming updates passed.');
}finally{app.unmount();dom.window.close();}
// 使用统计 UI 已迁至管理中心，覆盖随组件迁至 tests/hub/usage-python.test.mjs
// （侧边栏旧组件与其回归用例一并移除，避免悬空测试）
const questions = spawnSync(process.execPath, [path.resolve('tests/chat-ui/questions.test.mjs')], { stdio: 'inherit' });
assert.equal(questions.status, 0, 'Shared user question callback regression');
const scroll = spawnSync(process.execPath, [path.resolve('tests/chat-ui/scroll-follow.test.mjs')], { stdio: 'inherit' });
assert.equal(scroll.status, 0, 'Scroll follow regression');
const retry = spawnSync(process.execPath, [path.resolve('tests/chat-ui/api-error-retry.test.mjs')], { stdio: 'inherit' });
assert.equal(retry.status, 0, 'Error retry eligibility and draft isolation regression');
const guardContinue = spawnSync(process.execPath, [path.resolve('tests/chat-ui/guard-continue.test.mjs')], { stdio: 'inherit' });
assert.equal(guardContinue.status, 0, 'Guard-stop continue eligibility regression');
const apiErrorCard = spawnSync(process.execPath, [path.resolve('tests/chat-ui/api-error-card.test.mjs')], { stdio: 'inherit' });
assert.equal(apiErrorCard.status, 0, 'API error card request-model panel regression');
const richComponents = spawnSync(process.execPath, [path.resolve('tests/chat-ui/rich-components.test.mjs')], { stdio: 'inherit' });
assert.equal(richComponents.status, 0, 'Rich components (envelope/registry/derivation/blocks) regression');
const itemList = spawnSync(process.execPath, [path.resolve('tests/chat-ui/item-list.test.mjs')], { stdio: 'inherit' });
assert.equal(itemList.status, 0, 'Item list (steps / cards: icons, parser, builder, markdown integration) regression');
const flowBars = spawnSync(process.execPath, [path.resolve('tests/chat-ui/flow-bars.test.mjs')], { stdio: 'inherit' });
assert.equal(flowBars.status, 0, 'Flow diagram and bars (envelope / DSL / builders / prompt selection) regression');
const streamingMarkdown = spawnSync(process.execPath, [path.resolve('tests/chat-ui/streaming-markdown.test.mjs')], { stdio: 'inherit' });
assert.equal(streamingMarkdown.status, 0, 'Streaming incremental freeze (boundary + MarkdownText host) regression');
const pythonWorkspace = spawnSync(process.execPath, [path.resolve('tests/chat-ui/python-workspace.test.mjs')], { stdio: 'inherit' });
assert.equal(pythonWorkspace.status, 0, 'Python workspace storage and download card regression');
const micropipManifest = spawnSync(process.execPath, [path.resolve('tests/chat-ui/micropip-manifest.test.mjs')], { stdio: 'inherit' });
assert.equal(micropipManifest.status, 0, 'micropip reuse manifest (probe/record/scope/restore) regression');
const chatDatabase = spawnSync(process.execPath, [path.resolve('tests/chat-ui/chat-database.test.mjs')], { stdio: 'inherit' });
assert.equal(chatDatabase.status, 0, 'Chat database migrations and stream persistence regression');
const visionTimeline = spawnSync(process.execPath, [path.resolve('tests/chat-ui/vision-timeline.test.mjs')], { stdio: 'inherit' });
assert.equal(visionTimeline.status, 0, 'Vision screenshot timeline ordering regression');
const guardConfirm = spawnSync(process.execPath, [path.resolve('tests/chat-ui/guard-confirm.test.mjs')], { stdio: 'inherit' });
assert.equal(guardConfirm.status, 0, 'Guard confirm bar (plan-card design language) regression');
const pageQuote = spawnSync(process.execPath, [path.resolve('tests/chat-ui/page-quote.test.mjs')], { stdio: 'inherit' });
assert.equal(pageQuote.status, 0, 'Page quote bar (pending/confirmed) and <page_quote> envelope regression');

const workspaceArtifacts = spawnSync(process.execPath, [path.resolve('tests/chat-ui/workspace-artifacts.test.mjs')], { stdio: 'inherit' });
assert.equal(workspaceArtifacts.status, 0, 'Unified chat artifacts without Python');

const skillCapture = spawnSync(process.execPath, [path.resolve('tests/chat-ui/skill-capture.test.mjs')], {stdio:'inherit'});
assert.equal(skillCapture.status,0,'Skill capture confirmation and persistence');

const agentImageViewer = spawnSync(process.execPath, [path.resolve('tests/chat-ui/agent-image-viewer.test.mjs')], {stdio:'inherit'});
assert.equal(agentImageViewer.status,0,'Agent image card (no id caption) and shared image viewer overlay');

const messageUploads = spawnSync(process.execPath, [path.resolve('tests/chat-ui/message-uploads.test.mjs')], {stdio:'inherit'});
assert.equal(messageUploads.status,0,'Uploaded file elements (image zoom / web preview / download only)');

const historyDrawerTags = spawnSync(process.execPath, [path.resolve('tests/chat-ui/history-drawer-tags.test.mjs')], {stdio:'inherit'});
assert.equal(historyDrawerTags.status,0,'History drawer tag edit/save/flush, focus and rename UI regression');
