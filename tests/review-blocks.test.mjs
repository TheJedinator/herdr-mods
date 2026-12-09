import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Draw into plain records: each element keeps its children, text and click handler.
function element() {
  const parts = [];
  const e = new Proxy({ parts,
    child(value) { parts.push(value); return e; },
    children(values) { parts.push(...values); return e; },
    when(on, build) { if (on) build(e); return e; },
    on_click(handler) { e.click = handler; return e; },
  }, { get: (target, key) => key in target ? target[key] : () => e });
  return e;
}
globalThis.blocksTestUI = { div: element, v_flex: element, TextView: { markdown: (_id, text) => element().child(text) } };
const hooks = registerHooks({ resolve(name, ctx, next) {
  const names = { 'gpui-kit': 'div', 'gpui-base': 'v_flex,TextView' }[name];
  return names ? { shortCircuit: true, url: `data:text/javascript,export const {${names}} = globalThis.blocksTestUI` } : next(name, ctx);
} });
const { bodyBlocks, noteBody } = await import('../mods/review/blocks.js');
hooks.deregister();

const md = text => ({ kind: 'markdown', text });
test('mixed-case nested disclosures retain markdown and initial open state', () => {
  assert.deepEqual(bodyBlocks('before<DETAILS open>\n<SUMMARY><strong>A</strong> <code>B</code></SUMMARY>\n**outer**\n<details><summary>inner</summary>x</details></DETAILS>after'), [
    md('before'), { kind: 'details', title: 'A B', open: true, blocks: [md('\n**outer**\n'), { kind: 'details', title: 'inner', open: false, blocks: [md('x')] }] }, md('after'),
  ]);
});
test('fences suppress tags and only close on matching markers of sufficient length', () => {
  for (const marker of ['`', '~']) {
    const input = `${marker.repeat(4)}html\n<details><summary>literal</summary>\n${marker.repeat(3)}\n</details>\n${marker.repeat(4)}\n`;
    assert.deepEqual(bodyBlocks(`${input}<details><summary>real</summary></details>`), [md(input), { kind: 'details', title: 'real', open: false, blocks: [] }]);
  }
});
test('incomplete tags and unclosed outer disclosures retain their original text', () => {
  for (const input of ['<details><summary>missing close', '<details>no summary</details>', '<details><summary>x</summary><details><summary>y</summary></details>', '</details>']) {
    assert.deepEqual(bodyBlocks(input), [md(input)]);
  }
});

test('Compass footer fields fold together without decoding or hiding nearby findings', () => {
  const footer = '<!-- prior_findings:W10= -->\n<!-- compass-context:YWJj -->\n<!-- reviewed_diff_hash:abc -->\n<!-- compass-review-provenance:xyz -->';
  assert.deepEqual(bodyBlocks(`Finding\n${footer}\nNext finding`), [md('Finding\n'),
    { kind: 'details', title: 'Compass metadata', open: false, blocks: [md(footer)] }, md('\nNext finding')]);
  for (const literal of [['```html', footer, '```'].join('\n'), '<!-- compass-context:unfinished', '<!-- ordinary note -->', 'YWJj'.repeat(100)]) {
    assert.deepEqual(bodyBlocks(literal), [md(literal)]);
  }
});

test('a comment body keeps Compass context off screen until its disclosure is opened', () => {
  const raw = '<!-- compass-context:YWJj -->', expanded = new Map(), cache = new Map();
  const walk = function* (el) { yield el; for (const part of el.parts ?? []) yield* walk(part); };
  const draw = () => [...walk(noteBody({}, 'n', `Visible finding\n${raw}`, expanded, cache))];
  const cx = { notify() {} };
  assert.ok(draw().includes('Visible finding\n') && !draw().includes(raw));
  draw().find(el => el.parts?.includes('▸ Compass metadata')).click({}, cx);
  assert.ok(draw().includes(raw));
  draw().find(el => el.parts?.includes('▾ Compass metadata')).click({}, cx);
  assert.ok(!draw().includes(raw));
});
