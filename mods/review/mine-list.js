import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, appHome, readTextFile, run } from "herdr";
import { loadPRs, mergePR } from "./mine.js";
import { findAgent, repairOrPick } from "./agents.js";
import { msg, prMeta } from "./lib.js";
import { prefetch } from "./clones.js";

const POLL = 60000;
const SNAPSHOT = "review.mine"; // the last list, drawn at once on start while it refreshes
const seenKey = url => `review.seen:${url}`;
const errorText = err => msg(err).slice(0, 800);
const spinner = t => svg('mods/workspace-chrome/spinner.svg').size(12).flex_none().text_color(t.working).spin(900);
const button = (t, id, label, click, enabled = true, pending = false) => h_flex().id(id).flex_none().items_center().gap(3).rounded(4).px(5).py(2)
  .text_color(pending ? t.foreground : enabled ? t.accent : t.dim).when(enabled, e => e.cursor_pointer().hover(s => s.bg(t.hover))
    .on_click((_e, cx) => { cx.stop_propagation(); click(cx); })).when(pending, e => e.child(spinner(t))).child(label);
const badge = (text, color) => div().rounded(4).border_1().border_color(color).text_color(color).px(4).child(text);

// The Mine segment: my open PRs across repos and the ones merged this week, grouped by what
// they need from me. A row opens the PR's tab; its buttons merge, open GitHub or send an agent.
export class MinePRs {
  constructor(panel) {
    this.panel = panel;
    this.rows = []; this.agentMap = new Map(); this.due = 0;
    try { this.rows = JSON.parse(localStorage.getItem(SNAPSHOT) ?? "[]"); this.loaded = this.rows.length > 0; } catch { this.rows = []; }
  }

  tick(cx) { if (Date.now() >= this.due) this.refresh(cx); }

  refresh(cx) {
    if (this.panel.dry || this.loading || this.busy) return;
    this.loading = true; this.arm = null; cx.notify();
    cx.spawn(async cx => {
      try {
        const raw = await readTextFile(`${appHome()}/review.local.json`);
        const login = raw == null ? null : JSON.parse(raw)?.compass_login;
        if (login != null && typeof login !== 'string') throw new Error('compass_login must be a GitHub login string');
        const rows = await loadPRs(login);
        const before = this.loaded ? new Map(this.rows.map(pr => [pr.url, pr])) : null;
        this.rows = rows; this.loadError = null; this.loaded = true;
        localStorage.setItem(SNAPSHOT, JSON.stringify(rows));
        cx.notify();
        this.panel.badge();
        if (before) await this.announce(before, rows);
        prefetch(rows.filter(pr => !pr.merged)).catch(() => {});
        const agentMap = new Map();
        for (const pr of rows) if (!pr.merged) {
          try { agentMap.set(pr.url, await findAgent(pr)); }
          catch (err) { agentMap.set(pr.url, { error: errorText(err) }); }
        }
        this.agentMap = agentMap;
      } catch (err) { this.loadError = errorText(err); }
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
    this.busy = { pr, action }; this.arm = this.note = null; cx.notify();
    cx.spawn(async cx => {
      try { await perform(cx); }
      catch (err) { this.note = errorText(err); }
      finally { this.busy = null; cx.notify(); }
    });
  }

  open(pr, cx, view) {
    if (pr.activity) localStorage.setItem(seenKey(pr.url), pr.activity);
    this.panel.open(pr, cx, view);
  }

  startRepair(pr, kind, cx) {
    this.task(pr, kind, cx, async () => {
      const message = await repairOrPick(pr, kind);
      if (message) { this.note = message; this.due = 0; }
    });
  }

  row(t, pr) {
    const agent = this.agentMap.get(pr.url), unread = pr.activity && pr.activity > (localStorage.getItem(seenKey(pr.url)) ?? '');
    const enabled = !this.loading && !this.busy && !this.loadError;
    const pending = this.busy?.pr === pr ? this.busy.action : null;
    const action = (id, label, click) => button(t, id, label, click, enabled, pending === id);
    const actions = h_flex().flex_wrap().gap(3).items_center()
      .child(button(t, 'web', 'GitHub ↗', cx => cx.open_url(pr.url)))
      .child(button(t, 'conversation', 'Conversation', cx => this.open(pr, cx, 'conversation')));
    const idle = agent?.terminal && agent.status === 'idle';
    const canAssign = !pr.merged && (!agent?.terminal || idle);
    if (agent?.terminal) actions.child(action('agent', `View ${agent.status} agent`, cx => this.task(pr, 'agent', cx, async () => {
      const current = await findAgent(pr);
      this.agentMap.set(pr.url, current);
      if (!current) throw new Error('No agent is currently working on this PR.');
      run(agents().some(a => a.address === current.terminal) ? 'agent.focus' : 'terminal.peek', { terminal: current.terminal });
    })));
    if (canAssign && pr.failed) actions.child(action('ci', idle ? 'Ask agent to fix CI' : 'Fix CI', cx => this.startRepair(pr, 'ci', cx)));
    if (canAssign && (pr.activity || pr.unresolved || pr.changesRequested)) actions.child(action('comments', idle ? 'Ask agent to address comments' : 'Address comments', cx => this.startRepair(pr, 'comments', cx)));
    if (!pr.merged && pr.ready) actions.child(button(t, 'merge', 'Merge…', cx => { this.arm = pr; cx.notify(); }, enabled));
    const colors = { red: t.ansi1, blue: t.ansi4, green: t.ansi2, purple: t.ansi5, muted: t.muted };
    const info = h_flex().items_center().flex_wrap().gap(4).child(badge(pr.status, colors[pr.tone]))
      .child(badge(pr.compass == null ? 'Compass unknown' : pr.compass ? '🧭 Compass reviewed' : '🚫🧭 No Compass review', pr.compass ? t.ansi2 : t.muted));
    if (unread) info.child(badge('📩 Unread', t.accent));
    if (pr.unresolved) info.child(badge(`📩 ${pr.unresolved} unresolved`, t.ansi3));
    return v_flex().id(pr.url).flex_none().gap(4).px(8).py(7).border_b(1).border_color(t.border).cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_e, cx) => this.open(pr, cx))
      .child(div().font_semibold().child(pr.title))
      .child(div().text_color(t.muted).child(`${pr.repo}#${pr.number}`))
      .child(div().text_size(11).text_color(t.dim).child(prMeta(pr))).child(info).child(actions)
      .when(Boolean(agent?.error), e => e.child(div().text_color(t.ansi3).child(`Agent lookup: ${agent.error}`)))
      .when(this.arm === pr || pending === 'confirm', e => e.child(v_flex().gap(3)
        .child(div().child(`Merge ${pr.repo}#${pr.number} into ${pr.target}?`)).child(div().child(`Expected head: ${pr.head}`))
        .child(h_flex().child(action('confirm', pending === 'confirm' ? 'Submitting merge…' : 'Confirm merge', cx => {
          if (this.arm === pr) this.task(pr, 'confirm', cx, async () => {
            try { this.note = await mergePR(pr); }
            finally { this.due = 0; this.loadError = 'Refreshing merge state…'; }
          });
        })).when(!pending, bar => bar.child(button(t, 'cancel', 'Cancel', cx => { this.arm = null; cx.notify(); }))))));
  }

  // The list's rows: notes, then the groups. `filter` matches words in the title, repo, number or branch.
  body(t, filter) {
    const out = [];
    if (this.loadError) out.push(div().px(8).py(4).text_size(12).text_color(t.ansi3).child(this.loadError));
    if (this.note) out.push(div().px(8).py(4).text_size(12).text_color(t.ansi3).child(this.note));
    const match = pr => !filter || `${pr.number} ${pr.title} ${pr.repo} ${pr.branch}`.toLowerCase().includes(filter);
    const groups = { 'Ready to merge': [], 'Needs attention': [], Waiting: [] }, merged = [];
    for (const pr of this.rows.filter(match)) {
      if (pr.merged) merged.push(pr);
      else groups[pr.needsAuthor || pr.unresolved ? 'Needs attention' : pr.ready ? 'Ready to merge' : 'Waiting'].push(pr);
    }
    if (!this.loaded && !this.loadError) out.push(h_flex().items_center().gap(4).px(8).py(6).child(spinner(t)).child('Loading pull requests…'));
    else if (!this.rows.some(pr => !pr.merged)) out.push(div().px(8).py(6).text_size(12).text_color(t.dim).child('No open pull requests.'));
    for (const [label, rows] of Object.entries(groups)) if (rows.length) {
      out.push(div().flex_none().px(8).py(5).bg(t.chrome).text_size(12).font_semibold().child(`${label} · ${rows.length}`));
      out.push(...rows.map(pr => this.row(t, pr)));
    }
    out.push(button(t, 'merged', `${this.expanded ? '▾' : '▸'} Recently merged · ${merged.length}`, cx => { this.expanded = !this.expanded; cx.notify(); }));
    if (this.expanded) out.push(...merged.map(pr => this.row(t, pr)));
    return out;
  }
}
