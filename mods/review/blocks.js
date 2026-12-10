import { div } from "gpui-kit";
import { v_flex, TextView } from "gpui-base";

// Recognize disclosures and Compass metadata, not arbitrary HTML.
export function bodyBlocks(markdown) {
  const blocks = [], stack = [];
  const tokens = /^ {0,3}(`{3,}|~{3,})([^\n]*)|<details\b([^<>]*)>|<\/details\s*>|^ {0,3}<!--/gim;
  const metadata = /(?:\s*<!--\s*(?:prior_findings|compass-context|reviewed_diff_hash|compass-review-provenance):[^<>]*-->)+/iy;
  const summary = /\s*<summary\s*>([\s\S]*?)<\/summary\s*>/iy;
  let start = 0, fence = '';
  function text(end, from = start) {
    if (end <= from) return;
    const target = stack.at(-1)?.blocks ?? blocks;
    const previous = target.at(-1), chunk = markdown.slice(from, end);
    if (previous?.kind === 'markdown') previous.text += chunk;
    else target.push({ kind: 'markdown', text: chunk });
  }
  for (let m; (m = tokens.exec(markdown));) {
    if (m[1]) {
      if (!fence && !(m[1][0] === '`' && m[2].includes('`'))) fence = m[1];
      else if (fence && m[1].startsWith(fence) && !m[2].trim()) fence = '';
      continue;
    }
    if (fence) continue;
    if (m[0].trimStart() === '<!--') {
      metadata.lastIndex = m.index;
      const group = metadata.exec(markdown);
      if (!group) continue;
      text(m.index);
      (stack.at(-1)?.blocks ?? blocks).push({ kind: 'details', title: 'Compass metadata', open: false, blocks: [{ kind: 'markdown', text: group[0] }] });
      start = tokens.lastIndex = metadata.lastIndex;
      continue;
    }
    if (m[3] !== undefined) {
      summary.lastIndex = tokens.lastIndex;
      const label = summary.exec(markdown);
      const valid = label && !/<\/?(?:details|summary)\b/i.test(label[1]) && /^\s*(?:open(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?\s*)?$/i.test(m[3]);
      text(m.index);
      stack.push({ index: m.index, title: valid ? label[1].replace(/<\/?(?:b|strong|i|em|code|s|del|kbd|small)\s*>/gi, '').replace(/\s+/g, ' ').trim() : null, open: /\bopen\b/i.test(m[3]), blocks: [] });
      if (valid) tokens.lastIndex = summary.lastIndex;
      start = tokens.lastIndex;
    } else if (stack.length) {
      text(m.index);
      const { index, title, open, blocks: children } = stack.pop();
      const target = stack.at(-1)?.blocks ?? blocks;
      if (title === null) text(tokens.lastIndex, index);
      else target.push({ kind: 'details', title, open, blocks: children });
      start = tokens.lastIndex;
    }
  }
  if (stack.length) { start = stack[0].index; stack.length = 0; }
  text(markdown.length);
  return blocks;
}
// A comment in one line: disclosures become their titles, Compass metadata and HTML comments
// are dropped, whitespace collapses. Safe on any body, truncated to `max`.
export function preview(markdown, max = 180) {
  const flatten = (list) => list.map((part) => (part.kind === 'details'
    ? (part.title === 'Compass metadata' ? '' : `${part.title} `)
    : part.text.replace(/<!--[\s\S]*?-->/g, ' '))).join(' ');
  const text = flatten(bodyBlocks(String(markdown ?? ''))).replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

// A comment body with its disclosures folded. `expanded` maps a disclosure id to open/closed;
// `cache` keeps each body's parse between frames.
export function noteBody(t, id, markdown, expanded, cache) {
  if (!cache.has(markdown)) cache.set(markdown, bodyBlocks(markdown || " "));
  const parts = (key, list) => v_flex().w_full().min_w(0).gap(4).children(list.map((part, i) => {
    const k = `${key}-${i}`;
    if (part.kind !== 'details') return div().w_full().min_w(0).child(TextView.markdown(k, part.text).raw_html(false).selectable(true).scrollable(false));
    const open = expanded.get(k) ?? part.open;
    return v_flex().w_full().min_w(0).rounded(6).border_1().border_color(t.border)
      .child(div().id(k).px(8).py(4).text_color(t.accent).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => { expanded.set(k, !open); cx.notify(); }).child(`${open ? '▾' : '▸'} ${part.title}`))
      .when(open, e => e.child(div().px(8).py(4).child(parts(k, part.blocks))));
  }));
  return parts(id, cache.get(markdown));
}
