import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, Popover } from "gpui-base";
import { focused, spaces, panes, theme, run, shared, setShared, notify, window, checking } from "herdr";
import { repoAt, msg, ago } from "./lib.js";
import * as host from "./hosting.js";
import { reviewScope, POLL_MS } from "./config.js";
import { parse, rewrite, PICKERS, PEOPLE, picked, hasToken, toggle } from "./filters.js";

const ICONS = "mods/workspace-chrome";
const CI = (t) => ({ success: t.ansi2, failed: t.ansi1, running: t.working, pending: t.dim });
const SEEN = "review.seen"; // shared: keys of in-scope PRs already announced

// The focused terminal's folder, on its space's machine.
function here() {
  const f = focused();
  if (!f) return null;
  const sp = spaces().find((s) => s.id === f.space);
  const inTab = panes().filter((p) => p.tab === f.tab && p.cwd);
  const cwd = f.cwd ?? inTab.find((p) => p.focused)?.cwd ?? inTab[0]?.cwd ?? sp?.folder;
  return cwd ? { cwd, on: sp?.machine ?? null, space: f.space } : null;
}

// The right-side panel: open PRs asking for my review (me by name, or a locally configured team),
// in the shown space's repo or the configured org. `gh search prs`
// qualifiers in the filter box (or the pickers) replace that queue with a search. A click opens
// the PR in its own tab. It also watches for new requests and posts a notification.
export class Panel {
  constructor(view, cx) {
    this.view = view;
    this.rows = []; this.at = 0; this.filter = ""; this.only = null; // null | "you"
    this.collapsed = new Set(); // repos whose rows are folded away
    this.quals = []; this.seq = 0; this.menu = null; // menu: the open picker's id
    this.input = InputState.new({ placeholder: "Filter, or author:alice review:approved …" });
    this.input.on("change", (_e, cx) => this.typed(this.input.value(), cx));
    this.input.on("submit", (_e, cx) => this.open(this.shown()[this.at], cx));
    this.dry = checking(); // `herdr-app check`: draw, but run no gh or git
    if (this.dry) return;
    cx.timer.every(60000, (cx) => { if (window()?.visible !== false) this.load(cx); });
    cx.timer.every(POLL_MS, (cx) => { if (window()?.visible !== false) this.watch(cx); });
    this.watch(cx);
  }

  // Reloads when the shown space moves to another folder (render calls this each frame).
  follow(cx) {
    if (this.dry) return;
    const w = here(), key = w ? `${w.on ?? ""}:${w.cwd}` : "none";
    if (key === this.where) return;
    this.where = key;
    cx.spawn(async (cx) => {
      try {
        const repo = w ? await repoAt(w.cwd, w.on) : null;
        if (this.where !== key) return;
        const same = repo?.repo === this.repo?.repo;
        this.repo = repo;
        if (!same || !this.loaded) this.load(cx);
      } catch (e) { this.error = msg(e); cx.notify(); }
    });
  }

  // The filter box changed: words filter the list now; changed qualifiers search again
  // after a pause in typing.
  typed(text, cx) {
    const { quals, words } = parse(text);
    this.filter = words; this.at = 0;
    if (quals.join(" ") !== this.quals.join(" ")) {
      this.quals = quals;
      this.debounce?.cancel();
      this.debounce = cx.timer.after(600, (cx) => this.load(cx));
    }
    cx.notify();
  }

  // Sets the filter box (a picker changed it).
  setText(text, cx) {
    this.input.set_value(text);
    this.typed(text, cx);
  }

  load(cx) {
    if (this.dry) return;
    const seq = ++this.seq, repo = this.repo, quals = this.quals;
    this.loading = true; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const scope = await reviewScope();
        const rows = quals.length ? await host.search(repo, quals, scope) : await host.queue(repo, scope);
        if (seq !== this.seq) return;
        this.scope = scope;
        this.rows = rows; this.error = null; this.loaded = true;
      } catch (e) { if (seq === this.seq) this.error = msg(e); }
      finally { if (seq === this.seq) { this.loading = false; cx.notify(); } }
    });
  }

  // New in-scope requests anywhere in the org: a notification for each (the first run only
  // records what's already there).
  watch(cx) {
    cx.spawn(async () => {
      try {
        const scope = await reviewScope();
        if (!scope.org) return;
        const all = await host.queue(null, scope);
        const seen = shared(SEEN);
        const keys = all.map((r) => `${r.repo}#${r.number}`);
        if (Array.isArray(seen)) {
          const known = new Set(seen);
          const fresh = all.filter((r) => !known.has(`${r.repo}#${r.number}`));
          for (const r of fresh.slice(0, 5)) {
            notify({ title: `Review requested${r.why === "you" ? "" : ` (${r.why})`}: #${r.number}`, body: `${r.title}\n${r.repo} · ${r.author}`, level: "info", timeout: 12000 });
          }
        }
        setShared(SEEN, keys);
      } catch { /* offline: next time */ }
    });
  }

  // Rows the filter and the You toggle keep, before folding.
  matching() {
    const f = this.filter.toLowerCase().replace(/^#/, "");
    const only = this.only && !this.quals.length; // search rows have no `why`
    return this.rows.filter((r) => (!only || r.why === "you")
      && (!f || `${r.number} ${r.title} ${r.author} ${r.repo} ${r.branch}`.toLowerCase().includes(f)));
  }

  // The rows to draw: a folded repo hides its rows but keeps its heading.
  shown() {
    return this.matching().filter((r) => !this.collapsed.has(r.repo));
  }

  toggleRepo(repo) {
    if (!this.collapsed.delete(repo)) this.collapsed.add(repo);
    this.at = 0;
  }

  // A repo's heading, with its PR count; a click folds the rows below it.
  repoHead(t, repo, n) {
    const open = !this.collapsed.has(repo);
    return h_flex().id(`rq-repo-${repo}`).h(24).flex_none().px(8).gap(4).items_center().cursor_pointer().rounded(5)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.toggleRepo(repo); cx.notify(); })
      .child(div().w(10).flex_none().text_size(9).text_color(t.dim).child(open ? "▾" : "▸"))
      .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(repo.toUpperCase()))
      .child(div().flex_none().text_size(10).text_color(t.dim).child(String(n)));
  }

  // Opens a PR in its own tab (or shows the tab it already has). The code comes from the
  // space's clone when the PR is in its repo; otherwise from GitHub's patches.
  open(r, cx) {
    if (!r) return;
    const name = `#${r.number} ${r.repo.split("/").pop()}`;
    const tab = spaces().flatMap((s) => s.tabs ?? []).find((t) => t.name === name);
    if (tab) { run("tab.select", { id: tab.id }); return; }
    const clone = this.repo?.repo === r.repo ? this.repo.main : null;
    run("tab.new", {
      name, mod: "review",
      props: { review: { host: this.repo?.host ?? "github.com", repo: r.repo, on: clone ? this.repo.on : null, clone,
        number: r.number, title: r.title, url: r.url, branch: r.branch, target: r.target, author: r.author } },
    });
    cx?.notify();
  }

  row(t, r, i) {
    const sel = i === this.at;
    return h_flex().id(`rq-${r.repo}-${r.number}`).h(46).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer()
      .when(sel, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.at = i; this.open(r, cx); })
      .child(v_flex().flex_1().min_w(0)
        .child(h_flex().gap(6).min_w(0)
          .child(div().flex_none().text_size(11.5).text_color(t.accent).child(`#${r.number}`))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(r.title)))
        .child(div().truncate().text_size(11).text_color(t.dim)
          .child(`${r.author}${r.draft ? " · draft" : ""}${r.fork ? " · fork" : ""} · ${ago(r.updated)}`)))
      .when(Boolean(r.ci), (e) => e.child(div().flex_none().size(8).rounded(4).bg(CI(t)[r.ci] ?? t.dim).tooltip(`Checks ${r.ci}`)))
      .when(r.unresolved > 0, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.blocked).child(`◆${r.unresolved}`)))
      .when(Boolean(r.why), (e) => e.child(div().flex_none().px(5).rounded(4).text_size(10).when(r.why === "you", (e) => e.bg(t.accent + "30").text_color(t.accent))
        .when(r.why !== "you", (e) => e.text_color(t.dim)).child(r.why === "you" ? "you" : "team")));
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
    if (this.quals.length) chips.push(div().id("rq-clear").px(7).py(1).text_size(10.5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.setText(this.filter, cx)).child("Clear"));
    return h_flex().flex_none().flex_wrap().px(10).pt(6).gap(4).items_center().children(chips);
  }

  render(cx) {
    this.follow(cx);
    const t = theme(), list = this.shown(), matched = this.matching();
    if (this.at >= list.length) this.at = Math.max(0, list.length - 1);
    const org = !this.repo;
    const { org: orgName, teams = [] } = this.scope ?? {};
    const body = [];
    if (this.error && !this.rows.length) body.push(div().p(8).text_size(12).text_color(t.ansi1).child(this.error));
    else if (!this.loaded) body.push(div().p(8).text_size(12).text_color(t.dim).child("Loading…"));
    else if (org && !orgName) body.push(div().p(8).text_size(12).text_color(t.dim).child("Open a GitHub checkout or configure a review organization."));
    else if (!matched.length) body.push(div().p(8).text_size(12).text_color(t.dim).child(this.rows.length || this.quals.length ? "Nothing matches." : "Nothing waiting on you here."));
    const counts = new Map();
    for (const r of matched) counts.set(r.repo, (counts.get(r.repo) ?? 0) + 1);
    const grouped = counts.size > 1; // one repo needs no heading: the header names it
    let repo = null, i = 0;
    for (const r of matched) {
      if (r.repo !== repo) { repo = r.repo; if (grouped) body.push(this.repoHead(t, repo, counts.get(repo))); }
      if (grouped && this.collapsed.has(repo)) continue;
      body.push(this.row(t, r, i++));
    }
    const you = this.rows.filter((r) => r.why === "you").length;
    return v_flex().id("review-panel").size_full().min_h(0).bg(t.background).text_size(13).text_color(t.foreground)
      .track_focus(this.view.handle)
      .on_key_down((e, cx) => {
        const n = list.length;
        if (e.key === "down" && n) this.at = (this.at + 1) % n;
        else if (e.key === "up" && n) this.at = (this.at + n - 1) % n;
        else if (e.key === "enter") return this.open(list[this.at], cx);
        else if (e.key === "escape" && this.filter) { this.input.set_value(""); this.filter = ""; }
        else return;
        cx.stop_propagation(); cx.notify();
      })
      .child(h_flex().h(38).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Review"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(org ? (orgName ? `all of ${orgName}` : "") : this.repo.repo))
        .when(this.loading, (e) => e.child(svg(`${ICONS}/spinner.svg`).size(12).flex_none().text_color(t.dim).spin(900)))
        .child(div().id("rq-refresh").flex_none().px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.load(cx)).child("Refresh")))
      .child(div().flex_none().mx(8).mt(8).h(30).px(8).flex().items_center().rounded(6).border_1().border_color(t.input)
        .child(Input.new(this.input).flex_1().h_full().text_size(12).text_color(t.foreground)))
      .child(this.pickers(t))
      .when(!this.quals.length, (e) => e.child(h_flex().flex_none().px(10).pt(6).gap(4).items_center()
        .children([[null, `All ${this.rows.length}`], ["you", `You ${you}`]].map(([k, label]) => div().id(`rq-only-${k ?? "all"}`).px(7).py(1).rounded(10)
          .text_size(10.5).cursor_pointer().border_1().border_color(this.only === k ? t.accent : t.border)
          .text_color(this.only === k ? t.accent : t.muted).on_click((_e, cx) => { this.only = k; this.at = 0; cx.notify(); }).child(label)))
        .child(div().flex_1())
        .when(teams.length > 0, (e) => e.child(div().text_size(10.5).text_color(t.dim).child(`you + ${teams.map((x) => x.split("/").pop()).join(", ")}`)))))
      .child(div().flex_1().min_h(0).relative().mt(4)
        .child(v_flex().id("rq-list").absolute().inset_0().overflow_y_scroll().px(4).pb(8).gap(1).children(body))
        .child(Scrollbar.vertical("rq-list").absolute().inset_0()))
      .when(Boolean(this.error) && this.rows.length > 0, (e) => e.child(div().flex_none().px(12).py(4).text_size(11).text_color(t.ansi1).truncate().child(this.error)));
  }
}
