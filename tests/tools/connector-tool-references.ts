import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ToolRegistry } from '../../tools/registry';

const SKILLS = {
  'browser-automation': ['interact', 'plan_tool', 'note_tool', 'file_util', 'skill_tool'],
  'browser-text-automation': [
    'web_search', 'read_website', 'browser_observe', 'browser_dom_explore', 'browser_interact',
    'browser_tabs', 'browser_navigation', 'browser_get_page_info', 'browser_wait',
    'browser_download_click', 'browser_input', 'browser_upload',
  ],
  'browser-data-harvest': [
    'browser_network_capture', 'browser_extract_data', 'browser_network_request', 'data_ref_tool',
    'xlsx_tool', 'js_run', 'python_run',
  ],
  'browser-vision-automation': ['screenshot', 'vision_gui'],
  'browser-mindmap': ['excalidraw_tool'],
};

export async function exportConnectorReferences(registry: ToolRegistry, check: boolean): Promise<void> {
  const root = resolve(process.cwd(), '../../AgentNexus-Backend/agent-nexus-backend/src/main/resources/connectors/browser-automation/skills');
  const protocol = pathToFileURL(resolve(process.cwd(), '../AgentNexus-Browser-CLI/packages/protocol/src/constants.ts'));
  const { TOOL_WHITELIST } = await import(protocol.href) as { TOOL_WHITELIST: readonly string[] };
  const names = Object.values(SKILLS).flat();
  if (names.length !== new Set(names).size || [...names].sort().join(',') !== [...TOOL_WHITELIST].sort().join(',')) {
    throw new Error('The connector skill references must cover the Browse CLI allowlist exactly once');
  }
  for (const [skill, tools] of Object.entries(SKILLS)) {
    const directory = join(root, skill, 'references');
    if (!check) mkdirSync(directory, { recursive: true });
    for (const name of tools) {
      const schema = registry.getTool(name)?.openaiSchema?.function;
      if (!schema?.description || !schema.parameters) throw new Error(`Missing extension schema for ${name}`);
      const content = [
        `# ${name}`, '',
        '此文件由浏览器扩展的工具注册表生成。调用时将参数对象传给 Browse CLI 的 `--args`。', '',
        schema.description.trim(), '', '## 参数', '', '```json',
        JSON.stringify(schema.parameters, null, 2), '```', '',
      ].join('\n');
      const file = join(directory, name + '.md');
      if (check) {
        if (readFileSync(file, 'utf8').replaceAll('\r\n', '\n') !== content) throw new Error(`Outdated: ${file}`);
      } else {
        writeFileSync(file, content, 'utf8');
      }
    }
    const expected = tools.map(name => name + '.md').sort().join(',');
    const actual = readdirSync(directory).filter(name => name.endsWith('.md')).sort().join(',');
    if (expected !== actual) throw new Error(`The connector reference directory has stale files: ${directory}`);
  }
  console.log(`${check ? 'Verified' : 'Exported'} ${names.length} Browse CLI tool references.`);
}
