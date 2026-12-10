import { div } from "gpui-kit";
import { v_flex, h_flex, Textarea, TextView, Popover } from "gpui-base";
import { ago } from "./lib.js";
import { noteBody, preview } from "./blocks.js";

// The PR's conversation. Overview: the description and a comment box. Threads: the whole
// conversation, newest activity first, one full-width row per thread. A thread reads as
// unread until it is expanded, and expanding advances Mine's seen watermark no further than
// the oldest thread still unread.

const PROSE = 720; // prose measure: long bodies never run the full table width
const VIEWS = ["overview", "files", "threads"];

export const viewName = (v) => (v === "conversation" ? "threads" : VIEWS.includes(v) ? v : "files");

const urlOf = (r) => r.r.url ?? `https://${r.r.host ?? "github.com"}/${r.r.repo}/pull/${r.r.number}`;
const threadKey = (r, id) => `review.thread:${urlOf(r)}:${id}`;
const seenKey = (r) => `review.seen:${urlOf(r)}`;
// Sorting and the row's time are the latest reply; an edit is activity for unread state only,
// so editing a comment never reorders the list.
const latestAt = (th) => th.notes.reduce((n, x) => Math.max(n, x.at ?? 0), 0);
const eventAt = (th) => th.notes.reduce((n, x) => Math.max(n, x.at ?? 0, x.edited ?? 0), 0);
const readAt = (r, id) => Date.parse(localStorage.getItem(threadKey(r, id)) ?? "") || 0;
// The mark keeps whole seconds; a note's time may carry milliseconds, so compare within one.
const isRead = (r, th) => readAt(r, th.id) >= eventAt(th) - 999;

// GitHub's timestamp text, not a number: Mine stores these strings and compares them as read.
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function readThread(r, th) {
  if (eventAt(th)) localStorage.setItem(threadKey(r, th.id), iso(eventAt(th)));
}

// Advances Mine's watermark no further than anything still unread: one unread thread holds it
// a second below that thread's activity, so a PR is never counted read while older feedback
// still needs an answer.
function advanceSeen(r) {
  let read = 0, unread = Infinity;
  for (const th of r.detail?.threads ?? []) {
    if (isRead(r, th)) read = Math.max(read, eventAt(th));
    else unread = Math.min(unread, eventAt(th));
  }
  if (!read) return;
  const stamp = unread === Infinity ? read : Math.min(read, unread - 1000);
  if (stamp <= 0) return;
  const next = iso(stamp), current = localStorage.getItem(seenKey(r));
  if (!current || Date.parse(next) > Date.parse(current)) localStorage.setItem(seenKey(r), next);
}

const showing = (r) => r.view_ === "threads" || r.view_ === "overview";

// Detail arrived. A poll while reading reorders nothing, reveals no new row and never touches
// a reply being typed: it queues a count for Show instead.
export function applyThreads(r, detail, cx, { poll = false } = {}) {
  const reading = poll && showing(r);
  if (reading) {
    const base = r.baseline ?? new Map((r.detail?.threads ?? []).map((th) => [th.id, eventAt(th)]));
    const fresh = detail.threads.filter((th) => eventAt(th) > (base.get(th.id) ?? -1)).length;
    // Freeze the order on screen, which may already be the reader's earlier freeze.
    if (fresh) { r.order ??= arranged(r, r.detail?.threads ?? []).map((th) => th.id); r.fresh = fresh; }
    r.baseline = base;
  } else { r.fresh = null; r.order = null; r.baseline = null; }
  r.detail = detail;
  r.threads = detail.threads.filter((t) => t.inline);
  r.general = detail.threads.filter((t) => t.general);
  if (r.replyToId) { const still = detail.threads.find((t) => t.id === r.replyToId); if (still) r.replyTo = still; }
  // Only a thread on screen has been read: opening Files leaves everything unread.
  if (r.view_ === "threads" && r.expandedId) {
    const open = detail.threads.find((t) => t.id === r.expandedId);
    if (open) readThread(r, open);
  }
  // An unresolved request made before the detail existed expands the first one now.
  if (r.pendingExpand && r.view_ === "threads" && r.threadFilter === "unresolved") {
    const first = arranged(r, r.threads).find(th => !th.resolved);
    r.pendingExpand = null;
    if (first) { r.expandedId = first.id; readThread(r, first); }
  }
  advanceSeen(r);
  cx?.notify();
}

// Enters the thread list, all or unresolved. Safe before the detail has loaded: unresolved
// opens its first thread when the detail arrives.
export function openThreads(r, unresolved, cx) {
  r.view_ = "threads";
  r.threadFilter = unresolved ? "unresolved" : "all";
  if (!unresolved) { r.pendingExpand = false; return cx?.notify(); }
  const first = arranged(r, r.threads ?? []).find(th => !th.resolved);
  if (first) { r.expandedId = first.id; r.pendingExpand = false; readThread(r, first); advanceSeen(r); }
  else r.pendingExpand = true;
  cx?.notify();
}

// Newest activity first; while fresh activity is queued the order the reader was given holds.
function arranged(r, list) {
  if (r.fresh && r.order) {
    const pos = new Map(r.order.map((id, i) => [id, i]));
    return list.filter((th) => pos.has(th.id)).sort((a, b) => pos.get(a.id) - pos.get(b.id));
  }
  return [...list].sort((a, b) => latestAt(b) - latestAt(a));
}

function showFresh(r, cx) {
  r.fresh = null; r.order = null; r.baseline = null; cx.notify();
}

function freshBar(r, t) {
  if (!r.fresh) return null;
  return h_flex().id("rv-th-fresh").px(16).py(6).gap(8).items_center().bg(t.raised).border_b(1).border_color(t.border).text_size(11.5)
    .child(div().flex_1().child(`${r.fresh} new since you opened this`))
    .child(r.button(t, "rv-th-show", "Show", (cx) => showFresh(r, cx), { primary: true }));
}

// A row: the original finding, then where it is and its reply count. Expanding it shows every
// note in reading order under the actions.
function row(r, t, th) {
  const open = r.expandedId === th.id;
  const first = th.notes[0] ?? { body: "" };
  const latest = th.notes[th.notes.length - 1] ?? first;
  const unread = !isRead(r, th) && th.notes.length > 1; // a first comment is not a new reply
  const where = th.inline ? `${th.path}${th.line ? `:${th.line}` : ""}` : "General";
  const title = preview(first.body) || `${first.author || "Reviewer"} ${first.decision || "commented"}`;
  const mark = unread ? `New reply · ${ago(latest.at)}` : ago(latest.at);
  return v_flex().id(`rv-th-${th.id}`).w_full().flex_none().border_b(1).border_color(t.border).hover((s) => s.bg(t.hover))
    .child(v_flex().px(16).py(8).gap(3).cursor_pointer().on_click((_e, cx) => {
      r.expandedId = open ? null : th.id; r.menuId = null;
      if (!open) { readThread(r, th); advanceSeen(r); }
      cx.notify();
    })
      .child(h_flex().w_full().gap(8).items_center()
        .child(div().flex_none().w(12).text_size(10.5).text_color(t.muted).child(open ? "▾" : "▸"))
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(12).child(title))
        .child(div().flex_none().text_size(10.5).text_color(unread ? t.accent : t.dim).child(mark)))
      .child(h_flex().w_full().gap(8).items_center().pl(20)
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.muted)
          .child(`${where}${th.notes.length > 1 ? ` · ${th.notes.length - 1} ${th.notes.length === 2 ? "reply" : "replies"}` : ""}`))
        .child(div().flex_none().text_size(10.5)
          .text_color(th.resolvable ? (th.resolved ? t.ansi2 : t.blocked) : t.dim)
          .child(th.resolvable ? (th.resolved ? "Resolved" : "Unresolved") : first.decision ?? ""))))
    .when(open, (e) => e.child(body(r, t, th)));
}

function actions(r, t, th) {
  const replying = r.replyToId === th.id;
  return h_flex().w_full().px(16).py(6).gap(12).items_center().border_t(1).border_color(t.border).text_size(11.5)
    .child(div().id(`rv-th-reply-${th.id}`).text_color(t.accent).cursor_pointer()
      .on_click((_e, cx) => {
        r.replyToId = replying ? null : th.id; r.replyTo = replying ? null : th;
        if (!replying) r.convReply.focus();
        cx.notify();
      })
      .child(replying ? "Cancel reply" : "Reply"))
    .when(th.inline && Boolean(th.line), (e) => e.child(div().id(`rv-th-diff-${th.id}`).text_color(t.muted).cursor_pointer()
      .on_click((_e, cx) => r.goTo({ path: th.path, line: th.line, side: th.side }, false, cx)).child("View in diff")))
    .child(div().flex_1())
    .when(th.resolvable, (e) => e.child(div().id(`rv-th-res-${th.id}`).text_color(t.muted).cursor_pointer()
      .on_click((_e, cx) => r.resolveThread(th, cx)).child(th.resolved ? "Unresolve" : "Resolve")))
    .when(Boolean(th.url), (e) => e.child(Popover.new(`rv-th-menu-${th.id}`).open(r.menuId === th.id)
      .on_open_change((o, cx) => { r.menuId = o ? th.id : null; cx.notify(); })
      .trigger(div().id(`rv-th-more-${th.id}`).px(6).py(1).rounded(4).border_1().border_color(t.border)
        .text_color(t.muted).cursor_pointer().hover((s) => s.border_color(t.accent)).child("…"))
      .content(v_flex().id(`rv-th-menu-panel-${th.id}`).p(4).gap(2).rounded(6).bg(t.popover).border_1().border_color(t.border).shadow_md()
        .child(h_flex().id(`rv-th-web-${th.id}`).px(8).py(4).gap(6).items_center().rounded(4).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { r.menuId = null; cx.open_url(th.url); })
          .child("GitHub ↗")))));
}

function body(r, t, th) {
  const notes = [...th.notes].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const replying = r.replyToId === th.id;
  return v_flex().w_full().gap(6)
    .children(notes.map((n, k) => v_flex().max_w(PROSE).w_full().pl(k ? 44 : 32).pr(16).py(3).gap(3)
      .child(h_flex().gap(8).text_size(11)
        .child(div().font_semibold().child(n.author || "ghost"))
        .child(div().text_color(t.dim).child(ago(n.at)))
        .when(Boolean(n.edited), (e) => e.child(div().text_color(t.dim).child("edited"))))
      .child(div().w_full().text_size(12).child(noteBody(t, `rv-th-n-${th.id}-${k}`, n.body, r.folds, r.parsed)))))
    .child(v_flex().px(16).gap(6).pb(4)
      .child(actions(r, t, th))
      .when(replying, (e) => e.child(v_flex().max_w(PROSE).w_full().gap(6)
        .child(div().id("rv-th-reply-box").rounded(6).border_1().border_color(t.accent).p(6).cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Textarea.new(r.convReply).w_full().text_size(12).text_color(t.foreground)))
        .child(h_flex().justify_end().child(r.button(t, "rv-th-send", r.busy === "Reply" ? "Sending…" : "Reply",
          (cx) => r.replyThread(th, r.convReply, cx), { primary: true, disabled: Boolean(r.busy) }))))));
}

// The pull request itself: its description, and a box for a new comment.
export function overview(r, t) {
  const d = r.detail;
  const unresolved = r.threads.filter((th) => !th.resolved).length;
  return div().id("rv-overview").flex_1().min_h(0).overflow_y_scrollbar()
    .child(v_flex().w_full().pb(16)
      .children([freshBar(r, t)].filter(Boolean))
      .child(v_flex().max_w(PROSE).p(16).gap(10)
        .child(div().text_size(10.5).text_color(t.dim).child("DESCRIPTION"))
        .child(div().w_full().text_size(12.5)
          .child(d ? TextView.markdown(`rv-desc-${r.r.number}`, d.description || "_No description._").scrollable(false) : "Loading…"))
        .when(unresolved > 0, (e) => e.child(r.button(t, "rv-open-unresolved", `◆ ${unresolved} unresolved thread${unresolved === 1 ? "" : "s"}`,
          (cx) => r.openThreads(true, cx), { tooltip: "Read the feedback that still needs an answer" }))))
      .child(v_flex().max_w(PROSE).px(16).gap(6)
        .child(div().id("rv-cv-comment").rounded(6).border_1().border_color(t.border).p(6).cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Textarea.new(r.convComment).w_full().text_size(12).text_color(t.foreground)))
        .child(h_flex().justify_end().child(r.button(t, "rv-cv-post", r.busy === "Comment" ? "Posting…" : "Comment",
          (cx) => r.generalComment(cx), { disabled: Boolean(r.busy) })))));
}

// The whole conversation, newest activity first: general comments and reviews as well as
// inline threads; Unresolved narrows the list to threads that still need an answer.
export function conversation(r, t) {
  const d = r.detail, all = d ? d.threads : [];
  const inline = r.threads ?? [];
  const unresolved = inline.filter((th) => !th.resolved).length;
  const shown = arranged(r, r.threadFilter === "unresolved" ? inline.filter((th) => !th.resolved) : all);
  return div().id("rv-threads").flex_1().min_h(0).overflow_y_scrollbar()
    .child(v_flex().w_full()
      .child(h_flex().id("rv-thread-bar").px(16).py(8).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().text_size(11).text_color(t.dim)
          .child(d ? "Latest activity first" : "Loading threads…"))
        .children([["all", `All ${all.length}`], ["unresolved", `Unresolved ${unresolved}`]].map(([k, label]) =>
          r.button(t, `rv-th-filter-${k}`, label, (cx) => { r.threadFilter = k; cx.notify(); }, { primary: r.threadFilter === k }))))
      .children([freshBar(r, t)].filter(Boolean))
      .when(d && !shown.length, (e) => e.child(div().p(16).text_size(12).text_color(t.dim)
        .child(r.threadFilter === "unresolved" && all.length ? "No unresolved threads." : "No review threads or comments.")))
      .children(shown.map((th) => row(r, t, th))));
}
