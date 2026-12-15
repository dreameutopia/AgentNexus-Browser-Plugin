import { coerceNumber, isPlainObject, parseComponentJson } from './envelope';
import { richT } from './i18n';
import { evaluate, formatSimulationValue, normalizeSimulation } from './simulation';

const mounted = new WeakSet<Element>();
let nextTabId = 0;

function mountTabs(group: HTMLElement): void {
  const panels = Array.from(group.querySelectorAll<HTMLElement>(':scope > .rich-view-panel'));
  if (panels.length < 2) return;
  const doc = group.ownerDocument;
  const list = doc.createElement('div');
  list.className = 'rich-tab-list';
  list.setAttribute('role', 'tablist');
  const buttons = panels.map(panel => {
    const title = panel.querySelector<HTMLElement>(':scope > .rich-view-panel-title');
    const button = doc.createElement('button');
    const id = ++nextTabId;
    button.type = 'button';
    button.textContent = title?.textContent || richT().viewTab + ' ' + (list.children.length + 1);
    button.id = `rich-tab-${id}`;
    button.setAttribute('role', 'tab');
    panel.id = `rich-panel-${id}`;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', button.id);
    panel.tabIndex = 0;
    button.setAttribute('aria-controls', panel.id);
    if (title) title.hidden = true;
    list.append(button);
    return button;
  });
  const activate = (index: number) => {
    buttons.forEach((button, i) => {
      button.setAttribute('aria-selected', String(i === index));
      button.tabIndex = i === index ? 0 : -1;
      panels[i].hidden = i !== index;
    });
  };
  buttons.forEach((button, index) => {
    button.addEventListener('click', () => activate(index));
    button.addEventListener('keydown', event => {
      const count = buttons.length;
      const selected = event.key === 'ArrowRight' ? (index + 1) % count
        : event.key === 'ArrowLeft' ? (index + count - 1) % count
        : event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : -1;
      if (selected === -1) return;
      event.preventDefault();
      activate(selected);
      buttons[selected].focus();
    });
  });
  activate(0);
  group.prepend(list);
}

function mountQuiz(group: HTMLElement): void {
  const buttons = group.querySelectorAll<HTMLButtonElement>('.rich-quiz-choice');
  const result = group.querySelector<HTMLElement>('.rich-quiz-status');
  const details = group.querySelector<HTMLDetailsElement>('.rich-quiz-answer');
  if (!result || !details) return;
  const { quizCorrect, quizRetry } = richT();
  buttons.forEach(button => button.addEventListener('click', () => {
    const correct = button.dataset.choice === group.dataset.answer;
    buttons.forEach(other => {
      other.setAttribute('aria-pressed', String(other === button));
      delete other.dataset.result;
    });
    button.dataset.result = correct ? 'correct' : 'incorrect';
    result.textContent = correct ? quizCorrect : quizRetry;
    if (correct) details.open = true;
  }));
}

function mountSimulator(group: HTMLElement): void {
  const controls = group.querySelector<HTMLElement>('.rich-sim-controls');
  const results = group.querySelectorAll<HTMLElement>('.rich-sim-result');
  const parsed = parseComponentJson(group.dataset.simulation ?? '');
  const config = isPlainObject(parsed) ? normalizeSimulation(parsed) : null;
  if (!controls || !config || config.outputs.length !== results.length) return;
  const doc = group.ownerDocument;
  const values = new Map<string, number>();
  const metrics = config.outputs.map((output, index) => {
    const result = results[index];
    const value = result.querySelector('strong');
    const meter = output.range ? doc.createElement('meter') : null;
    if (meter && output.range) {
      meter.min = output.range.min;
      meter.max = output.range.max;
      meter.setAttribute('aria-label', output.label);
      result.append(meter);
    }
    return { output, value, meter };
  });
  const update = () => metrics.forEach(({ output, value, meter }) => {
    const number = evaluate(output.expr, values);
    if (value) value.textContent = formatSimulationValue(number, output.unit);
    if (meter) {
      meter.hidden = !Number.isFinite(number);
      if (!meter.hidden) meter.value = number;
    }
  });
  config.controls.forEach(control => {
    const label = doc.createElement('label');
    const name = doc.createElement('span');
    const current = doc.createElement('strong');
    const input = doc.createElement('input');
    name.textContent = control.label;
    input.type = 'range';
    input.min = String(control.min);
    input.max = String(control.max);
    input.step = String(control.step);
    input.value = String(control.value);
    input.setAttribute('aria-label', control.label);
    const read = () => {
      values.set(control.id, input.valueAsNumber);
      current.textContent = formatSimulationValue(input.valueAsNumber);
    };
    read();
    input.addEventListener('input', () => { read(); update(); });
    label.append(name, current, input);
    controls.append(label);
  });
  update();
}

function mountTable(table: HTMLTableElement): void {
  const body = table.tBodies[0];
  const header = table.tHead?.rows[0];
  if (!body || !header || body.rows.length < 2) return;
  // DOM 级幂等：模块被重复实例化（HMR / 多 bundle 副本）时 WeakSet 守卫会失效，
  // 同一张表只允许挂载一次（否则工具栏会逐次堆叠）
  if (table.dataset.richTableMounted === 'true') return;
  table.dataset.richTableMounted = 'true';
  const doc = table.ownerDocument;
  const rows = Array.from(body.rows);
  const cells = Array.from(header.cells);
  const text = rows.map(row => Array.from(row.cells, cell => cell.textContent ?? ''));
  let sortedColumn = -1;
  let ascending = true;
  const { filterRows, tableMatches, sortColumn } = richT();
  cells.forEach((cell, col) => {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'rich-table-sort';
    button.textContent = cell.textContent;
    button.setAttribute('aria-label', sortColumn.replace('{column}', cell.textContent ?? ''));
    cell.replaceChildren(button);
    button.addEventListener('click', () => {
      ascending = sortedColumn !== col || !ascending;
      sortedColumn = col;
      cells.forEach(item => item.removeAttribute('aria-sort'));
      cell.setAttribute('aria-sort', ascending ? 'ascending' : 'descending');
      const indexes = rows.map((_, index) => index);
      const numeric = cell.classList.contains('num');
      indexes.sort((left, right) => {
        const a = text[left][col];
        const b = text[right][col];
        const aMissing = !a.trim() || rows[left].cells[col].dataset.missing === 'true';
        const bMissing = !b.trim() || rows[right].cells[col].dataset.missing === 'true';
        if (aMissing !== bMissing) return aMissing ? 1 : -1;
        const x = numeric ? coerceNumber(a) : null;
        const y = numeric ? coerceNumber(b) : null;
        if (numeric && (x === null) !== (y === null)) return x === null ? 1 : -1;
        const order = x !== null && y !== null ? x - y : a.localeCompare(b, undefined, { numeric: true });
        return (ascending ? order : -order) || left - right;
      });
      body.append(...indexes.map(index => rows[index]));
    });
  });
  // 同一块里可能残留上一次挂载留下的工具栏（重渲染只替换了 <table> 节点时旧工具栏会留存），
  // 先清掉再插，避免工具栏堆叠成「一列筛选框」
  table.closest('.component-table-block')?.querySelectorAll('.rich-table-toolbar').forEach(node => node.remove());
  if (rows.length < 4) return;
  const toolbar = doc.createElement('div');
  toolbar.className = 'rich-table-toolbar';
  const input = doc.createElement('input');
  input.type = 'search';
  input.placeholder = filterRows;
  input.setAttribute('aria-label', filterRows);
  const count = doc.createElement('span');
  count.setAttribute('aria-live', 'polite');
  input.addEventListener('input', () => {
    const query = input.value.trim().toLocaleLowerCase();
    let shown = 0;
    rows.forEach((row, index) => {
      row.hidden = !text[index].some(value => value.toLocaleLowerCase().includes(query));
      if (!row.hidden) shown++;
    });
    count.textContent = query ? tableMatches.replace('{count}', String(shown)) : '';
  });
  toolbar.append(input, count);
  table.parentElement?.before(toolbar);
}

export function processRichInteractions(root: ParentNode): void {
  for (const node of root.querySelectorAll<HTMLElement>(
    '.rich-view-tabs, .rich-quiz, .rich-simulator, .rich-checklist-item, table.component-data-table',
  )) {
    if (mounted.has(node) || node.closest('[data-streaming]')) continue;
    mounted.add(node);
    if (node.classList.contains('rich-view-tabs')) mountTabs(node);
    else if (node.classList.contains('rich-quiz')) mountQuiz(node);
    else if (node.classList.contains('rich-simulator')) mountSimulator(node);
    else if (node.classList.contains('rich-checklist-item')) {
      node.addEventListener('click', () => node.setAttribute('aria-pressed', String(node.getAttribute('aria-pressed') !== 'true')));
    }
    else if (node.tagName === 'TABLE') mountTable(node as HTMLTableElement);
  }
}
