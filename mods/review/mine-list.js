import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Popover } from "gpui-base";
import { agents, appHome, readTextFile, run } from "herdr";
import { loadPRs } from "./mine.js";
import { findAgent, repairOrPick } from "./agents.js";
import { matcher, msg, prFields } from "./lib.js";
import { prefetch } from "./clones.js";
import { stackOrder, stackInfo } from "./stacks.js";

const POLL = 60000;
const SNAPSHOT = "review.mine"; // the last list, drawn at once on start while it refreshes
const errorText = err => msg(err).slice(0, 800);
const spinner = t => svg('mods/workspace-chrome/spinner.svg').size(12).flex_none().text_color(t.working).spin(900);
const key = pr => `${pr.repo}#${pr.number}`;

function byRepo(rows) {
  const groups = new Map();
  for (const pr of rows) {
    if (!groups.has(pr.repo)) groups.set(pr.repo, []);
    groups.get(pr.repo).push(pr);
  }
  return [...groups];
}
const unread = pr => pr.activity && Date.parse(pr.activity) > (Date.parse(localStorage.getItem(`review.seen:${pr.url}`)) || 0);
// Unresolved threads whose last word isn't mine. Snapshots from before `unanswered` count every one.
const toAnswer = pr => pr.unanswered ?? pr.unresolved ?? 0;
const ID = pr => `${pr.repo.replace(/\//g, "-")}-${pr.number}`;

// The Mine segment: my open PRs across repos, grouped by what they need from me — attention,
// then ready, then waiting and merged folded away. A row opens the PR's tab; its one reason
// opens the view that names it (unresolved threads), and its other actions sit behind ⋯.
// Merging stays in the PR's own tab, where the head it will merge is shown.
export class MinePRs {
  constructor(panel) {
    this.panel = panel;
    this.rows = []; this.agentMap = new Map(); this.due = 0;
    this.menu = null; // the row whose ⋯ menu is open
    this.waiting = false; this.merged = false; this.loadNote = null;
    try { this.rows = JSON.parse(localStorage.getItem(SNAPSHOT) ?? "[]"); this.loaded = this.rows.length > 0; } catch { this.rows = []; }
  }

  tick(cx) { if (Date.now() >= this.due) this.refresh(cx); }

  refresh(cx) {
    if (this.panel.dry || this.loading || this.busy) return;
    this.loading = true; cx.notify();
    cx.spawn(async cx => {
      try {
        const raw = await readTextFile(`${appHome()}/review.local.json`);
        const login = raw == null ? null : JSON.parse(raw)?.compass_login;
        if (login != null && typeof login !== 'string') throw new Error('compass_login must be a GitHub login string');
        const hidden = [];
        const rows = await loadPRs(login, hidden);
        const before = this.loaded ? new Map(this.rows.map(pr => [pr.url, pr])) : null;
        this.rows = rows; this.loadError = null; this.loaded = true;
        // GitHub's own message names the organization or repository it refused; the list says
        // only that rows were refused, so a workspace name never lands in the personal setup.
        this.loadNote = hidden.length ? `${hidden.length} pull request(s) hidden: GitHub refused access.` : null;
        localStorage.setItem(SNAPSHOT, JSON.stringify(rows));
        cx.notify();
        if (before) await this.announce(before, rows);
        prefetch(rows.filter(pr => !pr.merged)).catch(() => {});
        const agentMap = new Map();
        for (const pr of rows) if (!pr.merged) {
          try { agentMap.set(pr.url, await findAgent(pr)); }
          catch (err) { agentMap.set(pr.url, { error: errorText(err) }); }
        }
        this.agentMap = agentMap;
      } catch (err) { this.loadError = errorText(err); this.loadNote = null; }
      finally { this.loading = false; this.due = Date.now() + POLL; cx.notify(); }
    });
  }

  // What changed since the last list (or the snapshot from before a restart), as notifications.
  async announce(before, rows) {
    const events = [];
    for (const pr of rows) {
      const was = before.get(pr.url);
      if (!was) continue;
      const event = pr.merged && !was.merged ? ['Merged', 'success']
        : pr.ready && !was.ready ? [pr.status, 'success']
        : pr.failed && !was.failed ? ['CI failing', 'error']
        : pr.changesRequested && !was.changesRequested ? ['Changes requested', 'warning']
        : pr.activity && pr.activity > (was.activity ?? '') ? ['New feedback', 'info'] : null;
      if (event) events.push([pr, ...event]);
    }
    for (const [pr, title, level] of events.slice(0, 5)) await this.panel.announce(pr, `${title}: #${pr.number}`, level);
  }

  task(pr, action, cx, perform) {
    if (this.panel.dry || this.loading || this.loadError || this.busy || !this.rows.includes(pr)) return;
    this.busy = { pr, action }; this.note = null; cx.notify();
    cx.spawn(async cx => {
      try { await perform(cx); }
      catch (err) { this.note = errorText(err); }
      finally { this.busy = null; cx.notify(); }
    });
  }

  // Opening the PR is not reading it: the thread watermark moves when Threads are read.
  open(pr, cx, view) { this.panel.pick?.(pr); this.panel.open(pr, cx, view); }

  startRepair(pr, kind, cx) {
    this.task(pr, kind, cx, async () => {
      const message = await repairOrPick(pr, kind);
      if (message) { this.note = message; this.due = 0; }
    });
  }

  // The one thing between this PR and merge, most blocking first. A reason with a view opens
  // it; `act` marks a reason that is my move.
  reason(pr) {
    const owed = toAnswer(pr);
    if (pr.merged) return { text: `Merged into ${pr.target}` };
    if (owed) return { text: `${owed} comment${owed === 1 ? "" : "s"} to answer`, view: "unresolved", act: true };
    if (pr.failed) return { text: pr.failing?.length ? `${pr.failing[0]} failing${pr.failing.length > 1 ? ` +${pr.failing.length - 1}` : ""}` : "CI failing",
      view: pr.failing?.length ? "overview" : undefined, act: true, tip: pr.failing?.join("\n") };
    if (pr.changesRequested) return { text: "Changes requested", view: "threads", act: true };
    if (unread(pr)) return { text: "New feedback", view: "threads", act: true };
    if (pr.unresolved) return { text: `${pr.status} · ${pr.unresolved} open thread${pr.unresolved === 1 ? "" : "s"}`, view: "unresolved" };
    return { text: pr.autoMerge && !pr.ready ? `${pr.status} · merges when ready` : pr.status, ready: pr.ready };
  }

  // The row's secondary actions, in the order they matter.
  actions(pr, agent) {
    const idle = agent?.terminal && agent.status === 'idle';
    const canAssign = !pr.merged && (!agent?.terminal || idle);
    const list = [['web', 'GitHub ↗', cx => cx.open_url(pr.url)],
      ['threads', 'Threads', cx => this.open(pr, cx, 'threads')]];
    if (agent?.terminal) list.push(['agent', `View ${agent.status} agent`, cx => this.task(pr, 'agent', cx, async () => {
      const current = await findAgent(pr);
      this.agentMap.set(pr.url, current);
      if (!current) throw new Error('No agent is currently working on this PR.');
      run(agents().some(a => a.address === current.terminal) ? 'agent.focus' : 'terminal.peek', { terminal: current.terminal });
    })]);
    if (canAssign && pr.failed) list.push(['ci', idle ? 'Ask agent to fix CI' : 'Fix CI', cx => this.startRepair(pr, 'ci', cx)]);
    if (canAssign && (pr.activity || pr.unresolved || pr.changesRequested)) list.push(['comments', idle ? 'Ask agent to address comments' : 'Address comments', cx => this.startRepair(pr, 'comments', cx)]);
    return list;
  }

  more(t, pr, items, enabled, pending) {
    const id = `mine-${ID(pr)}`;
    return Popover.new(id).open(this.menu === pr.url)
      .on_open_change((open, cx) => { this.menu = open ? pr.url : null; cx.notify(); })
      .trigger(div().id(`${id}-more`).flex_none().px(5).rounded(4).text_size(12).text_color(t.muted)
        .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => cx.stop_propagation()).child("⋯"))
      .content(v_flex().id(`${id}-menu`).min_w(190).p(4).gap(1).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
        .children(items.map(([k, label, click]) => h_flex().id(`${id}-${k}`).h(26).px(8).gap(6).items_center().rounded(5)
          .text_size(12).text_color(enabled ? t.foreground : t.dim)
          .when(enabled, e => e.cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); this.menu = null; click(cx); }))
          .when(pending === k, e => e.child(spinner(t)))
          .child(label))));
  }

  row(t, pr, sel, depth = 0) {
    const agent = this.agentMap.get(pr.url);
    const stack = this.stacks?.get(pr.url);
    const enabled = !this.loading && !this.busy && !this.loadError;
    const pending = this.busy?.pr === pr ? this.busy.action : null;
    const reason = this.reason(pr);
    const items = this.actions(pr, agent);
    // Title, then a quiet line of facts; the reason sits where the eye lands after the title,
    // coloured only when it is my move (red) or the PR can ship (green).
    const tone = reason.act ? t.blocked : reason.ready ? t.ansi2 : t.muted;
    const working = agent?.terminal && agent.status !== 'idle';
    return v_flex().id(pr.url).flex_none().min_w(0).gap(2).pr(8).pl(8 + 14 * depth).py(6).rounded(6).cursor_pointer()
      .when(sel, e => e.bg(t.selected)).hover(s => s.bg(t.hover))
      .on_click((_e, cx) => this.open(pr, cx))
      .child(div().w_full().min_w(0).truncate().text_size(12.5).text_color(t.foreground).tooltip(pr.title).child(pr.title))
      .child(h_flex().gap(6).items_center().min_w(0).text_size(11)
        .child(div().flex_none().text_color(t.dim).child(`#${pr.number}`))
        .when(Boolean(stack), e => e.child(div().flex_none().text_color(t.muted)
          .tooltip(stack.below ? `Sits on #${stack.below.number}` : 'Bottom of the stack').child(`${stack.pos}/${stack.size}`)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).tooltip(pr.branch ?? '').child(pr.branch ?? ''))
        .when(Boolean(working), e => e.child(div().flex_none().text_color(t.working).tooltip(`An agent is ${agent.status} on this branch`).child('agent')))
        .child(h_flex().id(`${pr.url}-reason`).flex_shrink(1).min_w(0).truncate().rounded(4).px(4).text_color(tone)
          .when(Boolean(reason.tip), e => e.tooltip(reason.tip))
          .when(Boolean(reason.view), e => e.cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); this.open(pr, cx, reason.view); }))
          .child(reason.text))
        .when(items.length > 0, e => e.child(this.more(t, pr, items, enabled, pending))))
      .when(Boolean(agent?.error), e => e.child(div().text_size(11).text_color(t.ansi3).child(`Agent lookup: ${agent.error}`)));
  }

  // The rows by what they need: attention, ready, waiting; merged is counted apart.
  sections(filter) {
    const match = matcher(filter, prFields);
    const s = { attention: [], ready: [], waiting: [], merged: [] };
    for (const pr of this.rows.filter(match)) {
      if (pr.merged) s.merged.push(pr);
      else if (pr.needsAuthor || toAnswer(pr) || unread(pr)) s.attention.push(pr);
      else if (pr.ready) s.ready.push(pr);
      else s.waiting.push(pr);
    }
    return s;
  }

  // The rows the panel's keyboard walks, in drawing order and without folded ones.
  list(filter) {
    const s = this.sections(filter);
    return [s.attention, s.ready, this.waiting ? s.waiting : [], this.merged ? s.merged : []]
      .flatMap(rows => byRepo(rows).flatMap(([, group]) => stackOrder(group).map(({ pr }) => pr)));
  }

  repoHead(t, repo) {
    return h_flex().flex_none().h(20).px(8).pt(2).items_center()
      .child(div().min_w(0).truncate().text_size(10.5).font_medium().text_color(t.muted).tooltip(repo).child(repo));
  }

  // Same weight as the review groups: an open group is a section title, a folded one a quiet
  // counted line.
  heading(t, label, n, toggle, folded) {
    return h_flex().id(`mine-head-${label.split(" ")[0].toLowerCase()}`).flex_none().h(folded ? 24 : 28).px(8).gap(6).items_center().rounded(5)
      .when(!folded, e => e.mt(6))
      .when(Boolean(toggle), e => e.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => { toggle(); cx.notify(); }))
      .child(div().w(8).flex_none().text_size(9).text_color(t.dim).child(toggle ? (folded ? "▸" : "▾") : ""))
      .child(div().flex_1().min_w(0).truncate().text_size(folded ? 11.5 : 12).when(!folded, e => e.font_semibold())
        .text_color(folded ? t.muted : t.foreground).child(label))
      .child(div().flex_none().text_size(11).text_color(folded ? t.dim : t.muted).child(String(n)));
  }

  // The list's rows into `out`, with each drawn row's key in `slots` (aligned), so the panel
  // can reveal the selected one. `filter` matches the title, repo, number or branch.
  body(t, filter, sel, out, slots) {
    const add = (el, k = null) => { slots.push(k); out.push(el); };
    if (this.loadError) add(div().px(8).py(4).text_size(12).text_color(t.ansi3).child(this.loadError));
    if (this.loadNote) add(div().px(8).py(4).text_size(12).text_color(t.muted).child(this.loadNote));
    if (this.note) add(div().px(8).py(4).text_size(12).text_color(t.ansi3).child(this.note));
    const s = this.sections(filter);
    this.stacks = stackInfo(this.rows.filter(pr => !pr.merged));
    if (!this.loaded && !this.loadError) add(h_flex().items_center().gap(4).px(8).py(6).child(spinner(t)).child('Loading pull requests…'));
    else if (!this.rows.some(pr => !pr.merged)) add(div().px(8).py(6).text_size(12).text_color(t.dim).child('No open pull requests.'));
    const groups = [['Your move', s.attention, null], ['Ready to merge', s.ready, null],
      ['Waiting on others', s.waiting, 'waiting'], ['Recently merged', s.merged, 'merged']];
    for (const [label, rows, fold] of groups) {
      if (!rows.length) continue;
      const folded = fold ? !this[fold] : false;
      add(this.heading(t, label, rows.length, fold ? () => { this[fold] = !this[fold]; } : null, folded));
      if (!folded) for (const [repo, group] of byRepo(rows)) {
        add(this.repoHead(t, repo));
        for (const { pr, depth } of stackOrder(group)) add(this.row(t, pr, key(pr) === sel, depth), key(pr));
      }
    }
    return out;
  }
}
