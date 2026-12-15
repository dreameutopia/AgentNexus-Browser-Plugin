import assert from 'node:assert/strict';

export const component = (value, fence = 'component') =>
  '```' + fence + '\n' + (typeof value === 'string' ? value : JSON.stringify(value)) + '\n```';

const canonical = [
  ['metric', { type: 'stat', rows: [['Completed', 8]] }, '.stat-card-block', 'Completed'],
  ['ranking', { type: 'bars', rows: [['A', 55]], max: 100 }, '.bar-track', '55'],
  ['records', { type: 'table', rows: [{ area: 'West', count: 2 }] }, '.component-data-table', 'West'],
  ['events', { type: 'timeline', rows: [['Gate opened']] }, '.component-timeline-block', 'Gate opened'],
  ['hierarchy', { type: 'tree', rows: [['src/index.ts']] }, '.component-tree-block', 'index.ts'],
  ['findings', { type: 'insight', rows: [['Observed result']] }, '.component-insight-block', 'Observed result'],
  ['trend', { type: 'chart', kind: 'line', rows: [['Mon', 4], ['Tue', 9]] }, '.chart-block', 'Mon'],
  ['facts', { type: 'facts', items: { Cores: 6, Offline: false } }, '.rich-view-facts', 'false'],
  ['tasks', { type: 'checklist', items: ['Read guide', { title: 'Review', done: true }] }, '.rich-checklist-item', 'Read guide'],
  ['sources', { type: 'resources', items: [{ url: 'https://example.org/guide' }] }, '.rich-view-resources a', 'example.org'],
  ['FAQ', { type: 'details', text: 'See instructions' }, '.rich-view-details', 'See instructions'],
  ['comparison', { type: 'compare', children: [{ title: 'Fast', text: 'Short time' }, { title: 'Steady', text: 'Low cost' }] }, '.rich-view-compare', 'Short time'],
  ['views', { type: 'tabs', children: [{ title: 'Now', text: 'Live result' }, { title: 'Later', text: 'Projection' }] }, '.rich-view-tabs', 'Projection'],
  ['learn', { type: 'quiz', question: 'Choose one', options: ['First', 'Second'], answer: 0 }, '.rich-quiz', 'Choose one'],
  ['explore', { type: 'simulator', controls: { x: [0, 10] }, outputs: { Square: ['pow', 'x', 2] } }, '.rich-simulator', 'Square'],
];

const drift = [
  ['qualitative bars', component({ type: 'bars', rows: [['Observation', '0.92→0.62 quality change']] }), '.component-evidence-list, .component-data-table', 'quality change'],
  ['metric with only an unlabeled note', component({ type: 'stat', rows: [['Done', 8, 'Counted today']] }), '.stat-card-note', 'Counted today'],
  ['metric fields in reversed order', component({ type: 'stat', columns: ['Name', 'Value', 'Note', 'Change'], rows: [['Done', 8, 'Since Monday', '+2']] }), '.stat-card-trend.up', 'Since Monday'],
  ['metric object with value before label', component({ type: 'stat', items: [{ value: 8, note: 'Verified', label: 'Completed' }] }), '.stat-card-value', 'Verified', '8'],
  ['text in a component fence', component('Read source → verify\n\nConfirm\nRecord the result'), '.flow-canvas', 'Record the result'],
  ['Mermaid in a component fence', component('flowchart LR\nA[Read] --> B[Verify]'), '.diagram-block', 'Verify'],
  ['chart with labels and values', component({ type: 'line', labels: ['Mon', 'Tue'], values: [2, 6] }), '.chart-block', 'Tue'],
  ['chart without numeric data', component({ type: 'chart', rows: [['Response', '2026-12-03 release']] }), '.component-data-table', '2026-12-03'],
  ['guessed type with tabular data', component({ type: 'spreadsheet', data: [{ entry: 'Preserved' }] }), '.component-data-table', 'Preserved'],
  ['record array without an envelope', component([{ id: 1, result: 'Recovered' }]), '.component-data-table', 'Recovered'],
  ['single quotes, Python literals and trailing commas', component("{'type':'facts','items':{'Ready':True, 'Recorded':False,}, }"), '.rich-view-facts', 'true'],
  ['unknown leaf with siblings', component({ type: 'view', children: [{ type: 'imaginary', fallback: 'Keep this' }, { type: 'text', text: 'And this' }] }), '.rich-view', 'Keep this'],
  ['named panels without panel objects', component({ type: 'tabs', panels: { Before: 'Earlier text', After: 'Later text' } }), '.rich-view-tabs', 'Later text'],
  ['answer supplied as an option label', component({ type: 'quiz', title: 'A question', choices: ['First', 'Second'], answer: 'Second' }), '.rich-quiz[data-answer="1"]', 'A question'],
  ['answer flag on a choice', component({ type: 'quiz', title: 'A question', choices: [{ label: 'First' }, { label: 'Second', correct: true }] }), '.rich-quiz[data-answer="1"]', 'Second'],
  ['quiz without an answer', component({ type: 'quiz', question: 'Open question', options: ['First', 'Second'] }), '.rich-view', 'Open question'],
  ['unusable formula with fallback', component({ type: 'simulator', controls: { x: [0, 10] }, outputs: { Result: 'x * 2' }, fallback: 'Multiply by two' }), '.rich-view', 'Multiply by two'],
  ['checklist object map', component({ type: 'checklist', items: { Prepared: true, Reviewed: false } }), '.rich-checklist-item[aria-pressed="true"]', 'Prepared'],
  ['resource map', component({ type: 'links', items: { Example: 'https://example.org' } }), '.rich-view-resources a', 'Example'],
  ['bad resource scheme keeps label as text', component({ type: 'resources', items: [{ url: 'javascript:alert(1)', title: 'Plain label' }] }), '.rich-view-resources', 'Plain label'],
  ['untrusted tags in a rich string', component({ type: 'details', text: '<think>literal</think> <img src=x onerror=alert(1)>' }), '.rich-view-details', '<think>literal</think>'],
  ['component inside a quote', component({ type: 'details', text: '<think>literal</think>' }).split('\n').map(line => '> ' + line).join('\n'), '.rich-view-details', '<think>literal</think>'],
  ['component type as a fence name', component({ items: ['Read this'] }, 'CHECKLIST'), '.rich-checklist-item', 'Read this'],
  ['plain text fence remains code', component('Read this', 'text'), '.code-block-container', 'Read this'],
  ['JSON fence remains code', component({ type: 'checklist', items: ['Read this'] }, 'json'), '.code-block-container', 'Read this'],
  ['unfinished component remains code', '```component\n{"type":"text","text":"In flight"}\n> ```', '.code-block-container', 'In flight'],
  ['malformed JSON remains copyable', component('{"type":"facts","items":'), '.code-block-container', 'items'],
];

export async function simulateRichOutputs(render, JSDOM) {
  const codeBlock = '.code-block-container, .code-block-wrapper';
  const cases = [...drift];
  for (const [name, input, selector, text] of canonical) {
    cases.push(
      [`${name}: minimum required fields`, component(input), selector, text],
      [`${name}: optional metadata`, component({ ...input, title: 'An optional title', source: 'Example data', presentation: 'unrecognized' }), selector, text],
      [`${name}: nested in view`, component({ type: 'view', children: [input] }), selector, text],
    );
  }
  for (const [name, markdown, selector, text, selectedText] of cases) {
    const dom = new JSDOM(await render(markdown));
    try {
      const { body } = dom.window.document;
      const sourceOnly = selector === '.code-block-container';
      const selected = body.querySelector(sourceOnly ? codeBlock : selector);
      assert.ok(selected, `${name}: expected ${selector}`);
      if (selectedText) assert.equal(selected.textContent.trim(), selectedText, name);
      assert.ok(body.textContent.includes(text), `${name}: lost readable content ${text}`);
      assert.equal(body.querySelector('script, img[onerror], a[href^="javascript:"]'), null, name);
      if (!sourceOnly) {
        assert.equal(body.querySelector(codeBlock), null, name);
      }
    } finally {
      dom.window.close();
    }
  }
  return cases.length;
}

export async function verifyRichPromptExamples(prompt, render, JSDOM) {
  const nodeSelectors = new Map(canonical.map(([, input, selector]) => [input.type, selector]));
  const syntaxSelectors = new Map([
    ['flow', '.flow-canvas'], ['mermaid', '.diagram-block'], ['plantuml', '.diagram-block'],
    ['markmap', '.diagram-block'], ['diff', '.diff-block'],
    ['steps', '.component-items-block'], ['cards', '.component-items-block'],
  ]);
  function assertNode(node, body) {
    const selectors = { view: '.rich-view', panel: '.rich-view-panel', text: '.rich-view-text',
      grid: '.rich-view-grid', stack: '.rich-view-stack' };
    const selector = nodeSelectors.get(node.type) ?? syntaxSelectors.get(node.type) ?? selectors[node.type];
    assert.ok(selector && body.querySelector(selector), `Prompt teaches a component that did not render: ${node.type}`);
    for (const child of node.children ?? []) assertNode(child, body);
  }
  const examples = [...prompt.replace(/\r\n/g, '\n').matchAll(/^```(\w+)(?:[ \t][^\n]*)?\n([\s\S]*?)^```$/gm)];
  for (const [fence, lang, payload] of examples) {
    const dom = new JSDOM(await render(fence));
    try {
      const { body } = dom.window.document;
      if (lang === 'component') assertNode(JSON.parse(payload), body);
      else assert.ok(syntaxSelectors.has(lang) && body.querySelector(syntaxSelectors.get(lang)), `Prompt fence did not render: ${lang}`);
    } finally {
      dom.window.close();
    }
  }
  return examples.length;
}
