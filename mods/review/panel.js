import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, ScrollHandle, Popover } from "gpui-base";
import { focused, spaces, panes, theme, run, shared, setShared, notify, window, checking } from "herdr";
import { repoAt, msg, ago, matcher, prFields, prRef } from "./lib.js";
import * as host from "./hosting.js";
import { reviewScope, POLL_MS } from "./config.js";
import { parse, rewrite, PICKERS, PEOPLE, picked, hasToken, toggle } from "./filters.js";
import { MinePRs } from "./mine-list.js";
import { prefetch } from "./clones.js";
import { triage, waitingOnMe, tooBig } from "./triage.js";
import { stackOrder, stackInfo } from "./stacks.js";
import { openCommand } from "./open.js";

const ICONS = "mods/workspace-chrome";
const CI = (t) => ({ success: t.ansi2, failed: t.ansi1, running: t.working, pending: t.dim });
const SEEN = "review.seen"; // shared: keys of in-scope PRs already announced
const SEL = "review.sel";
const UNFOLDED = "review.unfolded"; // localStorage: triage groups the user opened (or folded: "-key")
const queueKey = (repo) => `review.queue:${repo?.repo ?? "org"}`; // localStorage: the scope's last queue
const keyOf = (r) => `${r.repo}#${r.number}`;
const SEGMENTS = ["mine", "reviewing", "repo"];

// The focused terminal's folder, on its space's machine.
function here() {
  const f = focused();
  if (!f) return null;
  const sp = spaces().find((s) => s.id === f.space);
  const inTab = panes().filter((p) => p.tab === f.tab && p.cwd);
  const cwd = f.cwd ?? inTab.find((p) => p.focused)?.cwd ?? inTab[0]?.cwd ?? sp?.folder;
  return cwd ? { cwd, on: sp?.machine ?? null, space: f.space } : null;
}

// The right-side panel, in two segments. Mine: my PRs across repos (mine-list.js). Reviewing:
// open PRs asking for my review (me by name, or a locally configured team), in the shown
// space's repo or the configured org; `gh search prs` qualifiers in the filter box (or the
// advanced pickers) replace that queue with a search. A click opens the PR in its own tab.
// It also watches for new requests and posts a notification. The selected row and the list's
// position come back with the tab, and reset when the scope or the filter changes.
export class Panel {
  constructor(view, cx) {
    this.view = view;
    this.rows = []; this.filter = ""; // the selected row is `sel`; `filter` is the input's words
    this.seg = SEGMENTS.includes(localStorage.getItem("review.segment")) ? localStorage.getItem("review.segment") : "mine";
    this.mine = new MinePRs(this);
    this.quals = []; this.seq = 0; this.menu = null; // menu: the open picker's id
    this.advanced = false; // the filter pickers, folded away until asked for
    try { this.unfolded = new Set(JSON.parse(localStorage.getItem(UNFOLDED) ?? "[]")); } catch { this.unfolded = new Set(); }
    this.texts = { mine: "", reviewing: "", repo: "" };
    this.seen = new Set(); // segments whose stored selection the next render should reveal
    this.scroll = ScrollHandle.new();
    try { this.saved = JSON.parse(localStorage.getItem(SEL) ?? "{}"); } catch { this.saved = {}; }
    this.sel = this.saved[this.seg] ?? null;
    if (this.sel) this.seen.add(this.seg);
    this.input = InputState.new({ placeholder: "Filter, or #123 to open a PR" });
    this.input.on("change", (_e, cx) => this.typed(this.input.value(), cx));
    this.input.on("submit", (_e, cx) => this.submit(cx));
    this.dry = checking(); // `herdr-app check`: draw, but run no gh or git
    if (this.dry) return;
    cx.timer.every(60000, (cx) => { if (window()?.visible !== false) this.load(cx); });
    cx.timer.every(POLL_MS, (cx) => { if (window()?.visible !== false) this.watch(cx); });
    this.watch(cx);
    const tick = (cx) => { if (window()?.visible !== false) this.mine.tick(cx); };
    tick(cx); cx.timer.every(1000, tick);
  }

  // Reloads when the shown space moves to another folder (render calls this each frame).
  follow(cx) {
    if (this.dry) return;
    const w = here(), key = w ? `${w.on ?? ""}:${w.cwd}` : "none";
    if (key === this.where) return;
    this.where = key;
    // After this frame: a spawn runs up to its first await at once, and notify during render is refused.
    cx.timer.after(0, (cx) => cx.spawn(async (cx) => {
      try {
        const repo = w ? await repoAt(w.cwd, w.on) : null;
        if (this.where !== key) return;
        const same = repo?.repo === this.repo?.repo;
        this.repo = repo;
        if (!same) this.reset(); // another scope: no row of the old one is the selection
        if (!same && this.seg === "repo") { this.rows = []; this.loaded = false; }
        if (!same && !this.quals.length && this.seg === "reviewing") {
          // Draw this scope's last queue at once; the load below replaces it.
          try { this.rows = JSON.parse(localStorage.getItem(queueKey(repo)) ?? "[]"); this.loaded = this.rows.length > 0; } catch {}
          cx.notify();
        }
        if (!same || !this.loaded) this.load(cx);
      } catch (e) { this.error = msg(e); cx.notify(); }
    }));
  }

  // Forgets the selection: a filter or a scope change makes the old row's place meaningless.
  reset() {
    this.sel = null; this.seen.delete(this.seg);
    delete this.saved[this.seg];
    this.keep();
  }

  keep() {
    try { localStorage.setItem(SEL, JSON.stringify(this.saved)); } catch {}
  }

  // The filter box changed. Mine searches its own list; the other two hand qualified text to
  // GitHub after a pause in typing.
  typed(text, cx) {
    this.texts[this.seg] = text;
    this.reset();
    if (this.seg === "mine") { this.filter = text; this.quals = []; }
    else {
      const { quals, words } = parse(text);
      this.filter = words;
      if (quals.join(" ") !== this.quals.join(" ")) {
        this.quals = quals;
        this.debounce?.cancel();
        this.debounce = cx.timer.after(600, (cx) => this.load(cx));
      }
    }
    cx.notify();
  }

  // Sets the filter box (a picker changed it).
  setText(text, cx) {
    this.input.set_value(text);
    this.typed(text, cx);
  }

  // Shows another segment, with the text it was left with. Tab return keeps its selection.
  // Review requests and This repo share the row list, so moving between them reloads it.
  switchSeg(key, cx) {
    if (key === this.seg) return;
    const was = this.seg;
    this.seg = key;
    localStorage.setItem("review.segment", key);
    this.filter = ""; this.quals = [];
    if (key !== "mine") {
      const { quals, words } = parse(this.texts[key]);
      this.quals = quals; this.filter = words;
    }
    this.input.set_value(this.texts[key]);
    this.sel = this.saved[key] ?? null;
    if (this.sel) this.seen.add(key);
    if (key === "repo" || (key === "reviewing" && (was === "repo" || this.quals.length))) {
      this.rows = [];
      try { if (key === "reviewing" && !this.quals.length) this.rows = JSON.parse(localStorage.getItem(queueKey(this.repo)) ?? "[]"); } catch {}
      this.loaded = this.rows.length > 0;
      this.load(cx);
    }
    cx.notify();
  }

  // The typed PR reference as a pull URL, or null. A bare number that a listed row carries
  // is that row, not a jump.
  jump() {
    const text = this.input.value().trim();
    if (!text) return null;
    const n = /^#?(\d+)$/.exec(text)?.[1];
    if (n && this.list().some((r) => String(r.number) === n)) return null;
    return prRef(text, { repo: this.repo, org: this.scope?.org });
  }

  // Enter: a typed reference opens that PR; otherwise the row with the typed number, or the
  // selected row.
  submit(cx) {
    const url = this.jump();
    if (url) return this.openUrl(url);
    const n = /^#?(\d+)$/.exec(this.input.value().trim())?.[1];
    this.open((n && this.list().find((r) => String(r.number) === n)) || this.current(), cx);
  }

  openUrl(url) { run(openCommand(url)); }

  load(cx) {
    if (this.dry) return;
    const seq = ++this.seq, repo = this.repo, quals = this.quals, browse = this.seg === "repo";
    this.loading = true; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const scope = await reviewScope();
        const rows = browse ? (repo ? host.search(repo, quals, scope) : [])
          : quals.length ? host.search(repo, quals, scope) : host.queue(repo, scope);
        const [list, members] = await Promise.all([rows, host.teamMembers(repo, scope.teams)]);
        if (seq !== this.seq) return;
        this.scope = scope; this.members = members;
        this.rows = list; this.error = null; this.loaded = true;
        if (!quals.length && !browse) {
          localStorage.setItem(queueKey(repo), JSON.stringify(list));
          prefetch(list.slice(0, 20)).catch(() => {});
        }
      } catch (e) { if (seq === this.seq) this.error = msg(e); }
      finally { if (seq === this.seq) { this.loading = false; cx.notify(); } }
    });
  }

  // New requests anywhere in the org that land in an open triage group: a notification for
  // each (the first run only records what's already there).
  watch(cx) {
    cx.spawn(async () => {
      try {
        const scope = await reviewScope();
        if (!scope.org) return;
        const [all, members] = await Promise.all([host.queue(null, scope), host.teamMembers(null, scope.teams)]);
        const seen = shared(SEEN);
        const keys = all.map((r) => `${r.repo}#${r.number}`);
        if (Array.isArray(seen)) {
          const known = new Set(seen);
          const fresh = all.filter((r) => !known.has(`${r.repo}#${r.number}`) && waitingOnMe([r], members));
          for (const r of fresh.slice(0, 5)) await this.announce(r, `Review requested${r.why === "you" ? "" : ` by ${r.author}`}: #${r.number}`, "info");
        }
        setShared(SEEN, keys);
      } catch { /* offline: next time */ }
    });
  }

  // The rows the filter keeps, before grouping.
  matching() {
    if (this.quals.length) return this.rows;
    const hit = matcher(this.filter, prFields);
    return this.rows.filter((r) => hit(r));
  }

  // The rows this segment draws, in the order they are drawn: the keyboard walks them.
  list() {
    if (this.seg === "mine") return this.mine.list(this.texts.mine);
    return this.groups().flatMap((g) => (this.isOpen(g) ? stackOrder(g.rows).map(({ pr }) => pr) : []));
  }

  // Reviewing's rows by what they ask of me (triage.js). A search names no requester, so its
  // rows stay in one group, in GitHub's order.
  groups() {
    const rows = this.matching();
    if (this.seg === "repo") {
      const open = [], big = [], drafts = [], bots = [];
      for (const r of rows) (r.bot ? bots : r.draft ? drafts : tooBig(r) ? big : open).push(r);
      return [{ key: "repo-open", label: this.quals.length ? "Search results" : "Open", rows: open },
        { key: "repo-big", label: "Too big", folded: true, rows: big },
        { key: "repo-drafts", label: "Drafts", folded: true, rows: drafts },
        { key: "repo-bots", label: "Bots", folded: true, rows: bots }].filter((g) => g.rows.length);
    }
    if (this.quals.length) return rows.length ? [{ key: "results", label: "Search results", rows }] : [];
    return triage(rows, this.members);
  }

  // A folded group opens on click and stays open; an open one can fold.
  isOpen(g) { return g.folded ? this.unfolded.has(g.key) : !this.unfolded.has(`-${g.key}`); }

  toggleGroup(g) {
    const k = g.folded ? g.key : `-${g.key}`;
    if (this.unfolded.has(k)) this.unfolded.delete(k); else this.unfolded.add(k);
    localStorage.setItem(UNFOLDED, JSON.stringify([...this.unfolded]));
  }

  // The selection moved: remember it, place the keyboard, and reveal the row next frame.
  pick(r) {
    if (!r) return;
    this.sel = keyOf(r);
    this.saved[this.seg] = this.sel;
    this.keep();
    this.seen.add(this.seg);
  }

  open(r, _cx, view) {
    if (!r) return;
    const { url, title, branch, target, author, head, baseSha, updated } = r;
    setShared("review.openHint", { url, title, branch, target, author, head, baseSha, updated });
    run(openCommand(url, view === "conversation" ? "threads" : view));
  }

  announce(r, title, level) {
    const view = /feedback|changes requested/i.test(title) ? (r.unresolved ? "unresolved" : "threads") : "resume";
    notify({ title, body: `${r.title}\n${r.repo}#${r.number}`, level, timeout: 12000, action: { name: openCommand(r.url, view) } });
  }

  // The selected row, for Enter and the keyboard's reveal.
  current() {
    const rows = this.list();
    return rows.find((r) => keyOf(r) === this.sel) ?? rows[0] ?? null;
  }

  // A group's heading. Open groups read as section titles; folded ones are a quiet line that
  // says how many wait behind it, so the noise is counted but never drawn.
  groupHead(t, g, open) {
    const quiet = g.folded && !open;
    return h_flex().id(`rq-group-${g.key}`).h(quiet ? 24 : 28).flex_none().px(8).gap(6).items_center().rounded(5)
      .when(!quiet, (e) => e.mt(6)).cursor_pointer().hover((s) => s.bg(t.hover))
      .when(Boolean(g.hint), (e) => e.tooltip(g.hint))
      .on_click((_e, cx) => { this.toggleGroup(g); cx.notify(); })
      .child(div().w(8).flex_none().text_size(9).text_color(t.dim).child(open ? "▾" : "▸"))
      .child(div().flex_1().min_w(0).truncate().text_size(quiet ? 11.5 : 12).when(!quiet, (e) => e.font_semibold())
        .text_color(quiet ? t.muted : t.foreground).child(g.label))
      .child(div().flex_none().text_size(11).text_color(quiet ? t.dim : t.muted).child(String(g.rows.length)));
  }

  // Reviewing's row: the title first, then who, where and how big, so a glance says whether
  // it fits the next ten minutes. The right edge holds unresolved threads (they open the
  // conversation) or checks that aren't green. Neither is my task, so neither is red.
  row(t, r, sel, depth = 0) {
    const unread = r.unresolved > 0;
    const stack = this.stacks?.get(r.url);
    const where = this.repo ? null : r.repo;
    const size = r.add != null ? `+${r.add} −${r.del}` : null;
    const ci = r.ci && r.ci !== "success" ? r.ci : null;
    return h_flex().id(`rq-${r.repo}-${r.number}`).flex_none().pr(8).pl(8 + 14 * depth).py(6).gap(8).items_center().rounded(6).cursor_pointer()
      .when(sel, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.pick(r); this.open(r, cx); })
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().gap(6).min_w(0).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).tooltip(r.title).child(r.title)))
        .child(h_flex().gap(6).min_w(0).text_size(11).text_color(t.dim)
          .child(div().flex_none().text_color(t.muted).child(r.author))
          .when(Boolean(where), (e) => e.child(div().min_w(0).truncate().child(where)))
          .child(div().flex_none().child(`#${r.number}`))
          .when(Boolean(stack), (e) => e.child(div().flex_none().text_color(t.muted)
            .tooltip(stack.below ? `Sits on #${stack.below.number}` : "Bottom of the stack").child(`${stack.pos}/${stack.size}`)))
          .when(Boolean(size), (e) => e.child(div().flex_none().child(size)))
          .when(Boolean(r.updated), (e) => e.child(div().flex_none().child(ago(r.updated))))))
      .when(unread, (e) => e.child(div().id(`rq-unresolved-${r.repo}-${r.number}`).flex_none().px(6).py(1).rounded(4)
        .text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Open the unresolved threads")
        .on_click((_e, cx) => { cx.stop_propagation(); this.pick(r); this.open(r, cx, "unresolved"); })
        .child(`${r.unresolved} thread${r.unresolved === 1 ? "" : "s"}`)))
      .when(!unread && Boolean(ci), (e) => e.child(div().flex_none().size(7).rounded(4).bg(CI(t)[ci] ?? t.dim).tooltip(`Checks ${ci}`)));
  }

  // A chip that opens a list of choices; `active` colours it as set.
  picker(t, id, label, active, items) {
    const panel = v_flex().id(`rq-menu-${id}`).min_w(170).p(4).gap(1).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
      .children(items.map(([text, on, pick], i) => h_flex().id(`rq-menu-${id}-${i}`).h(26).px(8).gap(8).items_center().rounded(5)
        .text_size(12).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => pick(cx))
        .child(div().w(10).flex_none().text_color(t.accent).child(on ? "✓" : ""))
        .child(div().child(text))));
    return Popover.new(`rq-pick-${id}`).open(this.menu === id)
      .on_open_change((o, cx) => { this.menu = o ? id : null; cx.notify(); })
      .trigger(div().id(`rq-pick-${id}-trigger`).px(7).py(1).rounded(10).text_size(10.5).cursor_pointer().border_1()
        .border_color(active ? t.accent : t.border).text_color(active ? t.accent : t.muted).hover((s) => s.bg(t.hover))
        .child(`${label} ▾`))
      .content(panel);
  }

  pickers(t) {
    const text = this.input.value();
    const set = (next, cx) => { this.menu = null; this.setText(next, cx); };
    const people = PEOPLE.filter(([, tok]) => hasToken(text, tok));
    const chips = [this.picker(t, "who", people.length ? `Me: ${people.map(([l]) => l.toLowerCase()).join(", ")}` : "Me", people.length > 0,
      PEOPLE.map(([label, tok]) => [label, hasToken(text, tok), (cx) => set(toggle(text, tok), cx)]))];
    for (const p of PICKERS) {
      const now = picked(text, p);
      chips.push(this.picker(t, p.id, now ? `${p.label}: ${now.toLowerCase()}` : p.label, Boolean(now),
        p.options.map(([label, tok]) => [label, tok ? now === label : !now, (cx) => set(rewrite(text, p.owns, tok ? [tok] : []), cx)])));
    }
    return h_flex().flex_none().flex_wrap().px(10).pt(6).gap(4).items_center().children(chips);
  }

  // "Filters 2 ▸": the pickers, folded away until asked for.
  advancedRow(t, teams) {
    const n = this.quals.length;
    return h_flex().flex_none().px(10).pt(6).gap(6).items_center()
      .child(h_flex().id("rq-advanced").flex_none().px(7).py(1).gap(3).rounded(10).text_size(10.5).cursor_pointer().border_1()
        .border_color(n ? t.accent : t.border).text_color(n ? t.accent : t.muted).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.advanced = !this.advanced; cx.notify(); })
        .child(`Filters${n ? ` ${n}` : ""}`)
        .child(div().text_size(9).child(this.advanced ? "▾" : "▸")))
      .child(h_flex().flex_1().min_w(0).gap(8).justify_end()
        .when(n > 0, (e) => e.child(div().id("rq-clear").text_size(10.5).text_color(t.dim).cursor_pointer()
          .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.setText(this.filter, cx)).child("Clear")))
        .when(teams.length > 0 && this.seg === "reviewing", (e) => e.child(div().truncate().text_size(10.5).text_color(t.dim)
          .child(`you + ${teams.map((x) => x.split("/").pop()).join(", ")}`))));
  }


  segment(t, key, label) {
    const on = this.seg === key;
    return div().id(`rq-seg-${key}`).flex_1().h(24).flex().items_center().justify_center().rounded(5).text_size(11.5).cursor_pointer()
      .when(on, (e) => e.bg(t.selected).text_color(t.foreground)).when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => this.switchSeg(key, cx))
      .child(label);
  }

  render(cx) {
    this.follow(cx);
    const t = theme(), mine = this.seg === "mine";
    const rows = this.list();
    const jump = this.jump();
    const { org: orgName, teams = [] } = this.scope ?? {};
    const org = !this.repo;
    const body = [], slots = [];
    const add = (el, key = null) => { slots.push(key); body.push(el); };
    if (mine) this.mine.body(t, this.texts.mine, this.sel, body, slots);
    else if (this.error && !this.rows.length) add(div().p(8).text_size(12).text_color(t.ansi1).child(this.error));
    else if (!this.loaded) add(div().p(8).text_size(12).text_color(t.dim).child("Loading…"));
    else if (org && !orgName) add(div().p(8).text_size(12).text_color(t.dim).child("Open a GitHub checkout or configure a review organization."));
    else if (this.seg === "repo" && org) add(div().p(8).text_size(12).text_color(t.dim).child("Focus a terminal in a GitHub checkout to browse its pull requests."));
    else {
      const groups = this.groups();
      this.stacks = stackInfo(this.rows);
      if (!groups.length) add(div().p(8).text_size(12).text_color(t.dim).child(this.rows.length || this.quals.length ? "Nothing matches."
        : this.seg === "repo" ? "No open pull requests in this repo." : "Nothing waiting on you here."));
      else if (this.seg === "reviewing" && !groups.some((g) => !g.folded)) add(div().px(8).pt(8).pb(4).text_size(12).text_color(t.muted).child("Nothing needs your review. The rest is below."));
      for (const g of groups) {
        const open = this.isOpen(g);
        add(this.groupHead(t, g, open));
        if (open) for (const { pr: r, depth } of stackOrder(g.rows)) add(this.row(t, r, keyOf(r) === this.sel, depth), keyOf(r));
      }
    }
    // The stored or moved selection: put the row back on screen once, and keep the keyboard on it.
    const place = slots.indexOf(this.sel);
    if (this.seen.has(this.seg) && place >= 0) {
      this.scroll.scroll_to_item(place);
      this.seen.delete(this.seg);
    }
    return v_flex().id("review-panel").size_full().min_h(0).bg(t.background).text_size(13).text_color(t.foreground)
      .track_focus(this.view.handle)
      .on_key_down((e, cx) => {
        const n = rows.length;
        if (n && (e.key === "down" || e.key === "up")) {
          // The first arrow lands on a row: there is no selection to move from.
          const i = rows.findIndex((r) => keyOf(r) === this.sel);
          this.pick(i < 0 ? rows[0] : rows[e.key === "down" ? (i + 1) % n : (i + n - 1) % n]);
        } else if (e.key === "enter") return this.submit(cx);
        else if (e.key === "escape" && this.advanced) this.advanced = false;
        else if (e.key === "escape" && this.texts[this.seg]) { this.input.set_value(""); this.typed("", cx); }
        else return;
        cx.stop_propagation(); cx.notify();
      })
      .child(h_flex().h(38).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Pull requests"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted)
          .child(mine ? "across repos" : org ? (orgName && this.seg === "reviewing" ? `all of ${orgName}` : "") : this.repo.repo))
        .when(mine ? this.mine.loading : this.loading, (e) => e.child(svg(`${ICONS}/spinner.svg`).size(12).flex_none().text_color(t.dim).spin(900)))
        .child(div().id("rq-refresh").flex_none().px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { this.load(cx); this.mine.refresh(cx); }).child("Refresh")))
      .child(h_flex().flex_none().mx(8).mt(8).p(2).gap(2).rounded(6).bg(t.chrome)
        .child(this.segment(t, "mine", `Mine ${this.mine.rows.filter((r) => !r.merged).length || ""}`.trim()))
        .child(this.segment(t, "reviewing", `To review ${(this.seg !== "repo" ? (this.quals.length ? this.rows.length : waitingOnMe(this.rows, this.members)) : "") || ""}`.trim()))
        .child(this.segment(t, "repo", this.repo ? this.repo.repo.split("/").pop() : "This repo")))
      .child(div().flex_none().mx(8).mt(8).h(30).px(8).flex().items_center().rounded(6).border_1().border_color(t.input)
        .child(Input.new(this.input).flex_1().h_full().text_size(12).text_color(t.foreground)))
      .when(Boolean(jump), (e) => e.child(h_flex().id("rq-jump").flex_none().mx(8).mt(4).px(8).py(4).gap(6).items_center().rounded(6)
        .cursor_pointer().bg(t.hover).hover((s) => s.bg(t.selected)).on_click(() => this.openUrl(jump))
        .child(div().flex_none().text_size(11.5).text_color(t.muted).child("Open"))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(jump.replace(/^https:\/\/[^/]+\//, "").replace("/pull/", "#")))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Enter"))))
      .when(!mine, (e) => e.child(this.advancedRow(t, teams)))
      .when(!mine && this.advanced, (e) => e.child(this.pickers(t)))
      .child(div().flex_1().min_h(0).relative().mt(4)
        .child(v_flex().id("rq-list").absolute().inset_0().overflow_y_scroll().px(4).pb(8).gap(1).track_scroll(this.scroll).children(body))
        .child(Scrollbar.vertical("rq-list").absolute().inset_0()))
      .when(!mine && Boolean(this.error) && this.rows.length > 0, (e) => e.child(div().flex_none().px(12).py(4).text_size(11).text_color(t.ansi1).truncate().child(this.error)));
  }
}
