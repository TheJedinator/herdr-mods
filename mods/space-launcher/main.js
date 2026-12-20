// Spaces launcher: pick an agent, a folder, what to start from and a branch name, and
// open the space — in a worktree when the folder is in a repo. Start-from is one
// searchable list: the default branch, open PRs, and local and origin branches.
// Blank choices fall back to the default agent, home, and a generated branch name.
//
// It shows in two places: the sidebar block (a "New space" row that opens it), and
// the dialog itself (an overlay, or the palette's "New space…").

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { closeOverlay, exec, home, knownAgents, layout, openOverlay, pickFolder, props, run, spaces, theme } from "herdr";
import { branches, createSpace, expand, generate, listStarts, mainCheckout, projectsFile, pullRequests, typedStart } from "./create.js";

const AGENTS = ["pi", "omp", "opencode", "claude", "yukon"];
const WIDE = 160; // below this the sidebar block is a rail

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < WIDE;

// The space you are in, else home: the folder a new worktree is cut from. A live
// pane folder can be a worktree that is already gone, so this goes by the space.
const here = () => spaces().find((s) => s.active)?.folder || home();

const ROW = 28;
const LIST_H = ROW * 10; // the list keeps its height as the filter narrows it

export default class SpaceLauncher extends View {
  init(_props, cx) {
    this.overlay = props()?.overlay ?? null;
    // The sidebar block has no state to keep.
    if (this.overlay === null) return;
    this.agent = "";
    this.generated = generate();
    this.reading = false; // the folder's repo is being read
    this.available = null; // { defaultBranch, branches } once read
    this.prs = []; // the repo's open PRs, once read
    this.pick = null; // { kind: "default" | "branch" | "pr", name?, number? }
    this.busy = false;
    this.step = "";
    this.error = "";
    this.repo = null; // the repo the folder is in, or null
    // From the sidebar's + on a repo: that repo's main checkout is the folder already.
    const seed = typeof props()?.folder === "string" && props().folder ? props().folder : here();
    this.folder = InputState.new({ value: seed });
    this.branch = InputState.new({ placeholder: `branch (empty: ${this.generated})` });
    this.filter = InputState.new({ placeholder: "search branches and PRs" });
    for (const input of [this.folder, this.branch, this.filter]) {
      input.on("submit", (_e, cx) => this.start(cx));
      input.on("focus", (_e, cx) => { this.focused = input; cx.notify(); });
      input.on("blur", (_e, cx) => { if (this.focused === input) this.focused = null; cx.notify(); });
    }
    this.folder.on("change", (_e, cx) => this.lookUpRepo(cx));
    // Typing means a new branch, so it drops the picked row; clearing the filter keeps it.
    this.filter.on("change", (_e, cx) => { if (this.filter.value().trim()) this.pick = null; cx.notify(); });
    cx.spawn(async (cx) => {
      try { this.agent = (await projectsFile()).defaultAgent; } catch { this.agent ||= "yukon"; }
      cx.notify();
    });
    cx.spawn(async (cx) => {
      try { this.agents = await knownAgents(); } catch { this.agents = []; }
      if (!this.agent) this.agent = this.agents.find((a) => a.installed)?.key ?? "yukon";
      cx.notify();
    });
    // The keyboard starts in the folder field: type to retarget, Enter to create.
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.after(50, () => this.folder.focus());
    this.lookUpRepo(cx, true);
  }

  close() {
    if (this.overlay !== null) closeOverlay(this.overlay);
  }

  // The folder's repo, its branches, and its open PRs. Local reads show at once;
  // `gh pr list` fills the PRs in when it answers.
  lookUpRepo(cx, first = false) {
    const folder = expand(this.folder.value().trim() || home()).replace(/\/+$/, "");
    const key = Date.now();
    this.read = key;
    cx.spawn(async (cx) => {
      // A space can outlive the folder it was made in (its worktree was removed): start from home.
      const exists = await exec("sh", ["-c", '[ -d "$1" ]', "space-launcher", folder]).catch(() => ({ code: 1 }));
      if (this.read !== key) return;
      if (exists.code !== 0 && this.folder.value().trim() && !this.movedHome) {
        this.movedHome = true;
        this.folder.set_value(home());
        return this.lookUpRepo(cx, true);
      }
      const repo = await mainCheckout(folder).catch(() => null);
      if (this.read !== key || (repo === this.repo && !first)) return;
      this.repo = repo;
      this.available = null;
      this.prs = [];
      this.pick = null;
      this.reading = Boolean(repo);
      cx.notify();
      if (!repo) return;
      const local = await branches(repo).catch(() => null);
      if (this.read !== key) return;
      this.available = local;
      this.reading = false;
      cx.notify();
      const prs = await pullRequests(repo).catch(() => []);
      if (this.read !== key) return;
      this.prs = prs;
      cx.notify();
    });
  }

  agentsList() {
    const known = this.agents ?? [];
    const order = new Map(AGENTS.map((k, i) => [k, i]));
    return [...known].sort((a, b) => (order.get(a.key) ?? 99) - (order.get(b.key) ?? 99) || a.name.localeCompare(b.name));
  }

  rows() {
    return listStarts({ available: this.available, prs: this.prs, filter: this.filter.value() });
  }

  // What the worktree starts from: the picked row, else the typed text, else the
  // default branch.
  startPoint() {
    return this.pick ?? typedStart(this.filter.value(), this.rows());
  }

  // Busy is set here, not in the task: Enter can arrive from the field's submit and
  // the dialog's key handler for the same press, and only one may create.
  start(cx) {
    if (this.busy) return;
    if (!this.agent) { this.error = "Choosing an agent…"; cx.notify(); return; }
    this.busy = true;
    this.error = "";
    this.step = "";
    cx.notify();
    const start = this.startPoint();
    // Empty means a generated name, and a PR or an existing branch names its own.
    const typed = this.branch.value().trim();
    cx.spawn(async (cx) => {
      try {
        const step = (text) => { this.step = text; cx.notify(); };
        await createSpace({ folder: this.folder.value(), typed, agent: this.agent, start }, step, cx);
        this.close();
      } catch (error) {
        this.busy = false;
        this.step = "";
        this.error = error?.message || String(error) || "Something went wrong.";
        cx.notify();
      }
    });
  }

  // The dialog's own keys, wherever the keyboard is: Enter creates from any field,
  // the arrows choose a row, Escape closes. Typing still goes to the focused field.
  key(e, cx) {
    if (e.key === "escape") { cx.stop_propagation(); return this.close(); }
    if (this.busy) return;
    if (e.key === "enter") { cx.stop_propagation(); return this.start(cx); }
    if (!["down", "up", "home", "end"].includes(e.key)) return;
    const rows = this.rows().filter((r) => r.kind !== "header");
    if (!rows.length) return;
    const at = rows.findIndex((r) => this.chosen(r));
    const next = e.key === "home" ? 0
      : e.key === "end" ? rows.length - 1
      : e.key === "down" ? (at + 1) % rows.length
      : (at <= 0 ? rows.length : at) - 1;
    this.choose(rows[next], cx);
    cx.stop_propagation();
  }

  // Picking a row chooses it and clears the filter, so the whole list is back with
  // the pick marked. Typing again drops the pick and means a new branch from origin.
  choose(r, cx) {
    this.pick = r.kind === "default" ? { kind: "default" }
      : r.kind === "pr" ? { kind: "pr", number: r.number }
      : { kind: "branch", name: r.name };
    this.filter.set_value("");
    cx.notify();
  }

  chosen(r) {
    const p = this.pick;
    if (!p) return false;
    return p.kind === r.kind && (p.name ?? null) === (r.name ?? null) && (p.number ?? null) === (r.number ?? null);
  }

  // The sidebar's launcher row; a rail keeps only the plus.
  rail(t) {
    const collapsed = narrow();
    return h_flex()
      .id("space-launcher-new")
      .h(30)
      .flex_none()
      .mx(collapsed ? 0 : 8)
      .px(collapsed ? 0 : 8)
      .gap(7)
      .items_center()
      .rounded(7)
      .text_size(12.5)
      .text_color(t.dim)
      .when(collapsed, (el) => el.justify_center().h(26).w(32).mx(0).rounded(6).tooltip("New space (⌘⇧N)"))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .cursor_pointer()
      .on_click(() => openOverlay({ mod: "space-launcher", kind: "dialog" }))
      .child(svg("mods/workspace-chrome/plus.svg").size(12))
      .when(!collapsed, (el) => el.child(div().flex_1().truncate().child("New space")).child(div().text_size(11).child("⌘⇧N")));
  }

  chip(t, key, label, on, click) {
    return div()
      .id(`sl-${key}-${label}`)
      .flex_none()
      .px(9)
      .py(3)
      .rounded(6)
      .border(1)
      .cursor_pointer()
      .text_size(12)
      .border_color(on ? t.accent : t.input)
      .when(on, (el) => el.bg(t.selected).text_color(t.foreground))
      .when(!on, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover)))
      .on_click(click)
      .child(label);
  }

  // The outline shows which field has the keyboard; the folder field starts there.
  field(t, input) {
    return Input.new(input)
      .h(32)
      .px(10)
      .items_center()
      .rounded(6)
      .border(1)
      .border_color(this.focused === input ? t.accent : t.input)
      .bg(t.background)
      .text_color(t.foreground);
  }

  // One row per thing to start from. The list keeps its height, so choosing a row or
  // narrowing the filter never moves the rest of the dialog.
  startRows(t, cx) {
    const rows = this.rows();
    if (this.reading && !rows.length) return [div().h(ROW).px(8).items_center().text_size(12).text_color(t.dim).child("…")];
    if (!rows.length) {
      return [div().h(ROW).px(8).items_center().text_size(12).text_color(t.dim)
        .child(this.filter.value().trim() ? "No match: Enter starts a new branch from origin" : "No branches yet")];
    }
    return rows.map((r) => {
      if (r.kind === "header") {
        return div().flex_none().h(22).px(8).items_center().text_size(10.5).font_medium().text_color(t.dim).child(r.label);
      }
      const on = this.chosen(r);
      return h_flex()
        .id(`sl-row-${r.kind}-${r.name ?? r.number ?? "default"}`)
        .flex_none()
        .h(ROW)
        .px(8)
        .gap(8)
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .text_size(12.5)
        .text_color(on ? t.foreground : t.muted)
        .when(on, (el) => el.bg(t.selected))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => this.choose(r, cx))
        .child(div().flex_none().text_color(t.dim).child(r.kind === "pr" ? `#${r.number}` : r.kind === "default" ? "●" : "⑂"))
        .child(div().flex_1().min_w(0).truncate().child(r.kind === "pr" ? r.label.replace(/^#\d+\s*/, "") || `#${r.number}` : r.label))
        .when(Boolean(r.hint), (el) => el.child(div().max_w(140).flex_none().truncate().text_size(11).text_color(t.dim).child(r.hint)))
        .when(Boolean(r.fork), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("fork")))
        .when(on, (el) => el.child(div().flex_none().text_color(t.accent).child("✓")));
    });
  }

  render(cx) {
    const t = theme();
    if (this.overlay === null) return this.rail(t);
    const where = this.repo ? `worktree of ${this.repo.split("/").pop()}` : "no repo here: the space opens in the folder";
    return v_flex()
      .id("space-launcher")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .w_full()
      .min_h(0)
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .child(div().text_size(15).font_semibold().text_color(t.foreground).child("New space"))
      // Agent
      .child(v_flex().gap(5)
        .child(h_flex().items_center().text_size(11.5).text_color(t.dim)
          .child(div().flex_1().child("Agent"))
          .child(div().id("sl-agent-settings").cursor_pointer().hover((s) => s.text_color(t.foreground)).tooltip("Default agent for new worktrees")
            .on_click(() => openOverlay({ mod: "agent-settings", kind: "dialog" })).child("settings")))
        .child(h_flex().gap(6).items_center().children(
          this.agentsList().filter((a) => a.installed).map((a) => this.chip(t, "agent", a.key, a.key === this.agent,
            () => { this.agent = a.key; cx.notify(); })),
        ).when(!(this.agents ?? []).some((a) => a.installed), (el) => el.child(div().text_size(12).text_color(t.dim).child("…")))))
      // Folder
      .child(v_flex().gap(5)
        .child(h_flex().items_center().text_size(11.5).text_color(t.dim)
          .child(div().flex_1().child("Folder"))
          .child(div().text_size(11).child(where)))
        .child(h_flex().gap(6).items_center()
          .child(this.field(t, this.folder).flex_1())
          .child(div().id("sl-browse").flex_none().px(9).py(5).rounded(6).border(1).border_color(t.input)
            .text_size(12).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Choose a folder")
            .on_click((_e, cx) => cx.spawn(async (cx) => {
              const chosen = await pickFolder({ prompt: "Open in" }).catch(() => null);
              if (!chosen) return;
              this.folder.set_value(chosen);
              this.lookUpRepo(cx);
              cx.notify();
            })).child("Browse"))))
      // Start from
      .child(v_flex().gap(5)
        .child(h_flex().items_center().text_size(11.5).text_color(t.dim)
          .child(div().flex_1().child("Start from"))
          .when(!this.repo, (el) => el.child(div().text_size(11).child("no repo: opens the folder")))
          .when(Boolean(this.repo && this.reading), (el) => el.child(div().text_size(11).child("reading…"))))
        .child(this.field(t, this.filter))
        .child(v_flex().h(LIST_H).min_h(0).flex_none().overflow_y_scrollbar().children(this.startRows(t, cx))))
      // Branch name
      .child(v_flex().gap(5)
        .child(div().text_size(11.5).text_color(t.dim).child("Branch name"))
        .child(this.field(t, this.branch)))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).text_size(12).child(this.error)))
      .child(h_flex().justify_end().gap(6).text_size(11).text_color(t.dim)
        .when(this.busy, (el) => el.child(div().frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)))
        .child(this.busy ? this.step || "working…" : "↵ create · esc close"));
  }
}
