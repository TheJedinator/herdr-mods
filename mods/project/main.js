// Project dialog: pick a repo, then name a branch and an agent, and make its worktree a space
// with that agent in it. Opened with props `{folder}` (a repo's main checkout, from the
// sidebar's +), it skips the pick and shows only the branch and agent.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import { run, props, closeOverlay, openOverlay, theme, spaces, exec, home } from "herdr";
import { AGENTS, git, expand, projectsFile, createWorktree } from "./create.js";

// The folders one level under dir that are git repos (.git a folder or a file).
async function reposIn(dir) {
  const script = 'for p in "$1"/*/; do [ -e "$p/.git" ] && printf "%s\\0" "${p%/}"; done; true';
  const r = await exec("sh", ["-c", script, "projects", dir]).catch(() => null);
  return r && r.code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

const ago = (s) => {
  const d = Date.now() / 1000 - s;
  return d < 3600 ? `${Math.max(1, Math.round(d / 60))}m` : d < 86400 ? `${Math.round(d / 3600)}h` : d < 86400 * 60 ? `${Math.round(d / 86400)}d` : `${Math.round(d / 86400 / 30)}mo`;
};

// The project's checkouts (`git worktree list`), the main one first, then the
// most recently committed: { path, branch, main, at }.
async function checkouts(path) {
  const list = await git(path, ["worktree", "list", "--porcelain"]);
  if (!list.ok) return [];
  const refs = await git(path, ["for-each-ref", "--format=%(refname:short)%09%(committerdate:unix)", "refs/heads"]);
  const when = new Map(refs.out.split("\n").map((l) => l.split("\t")).map(([b, at]) => [b, Number(at) || 0]));
  const out = [];
  for (const block of list.out.split(/\n\n+/)) {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (!path || lines.some((l) => l === "bare" || l.startsWith("prunable"))) continue;
    const branch = lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "") ?? null;
    out.push({ path, branch, main: out.length === 0, at: branch ? (when.get(branch) ?? 0) : 0 });
  }
  return out.sort((a, b) => b.main - a.main || b.at - a.at);
}

export default class Project extends View {
  init(_props, cx) {
    this.userHome = home();
    this.projects = []; // step 1's rows, branches read once below
    this.project = undefined; // the picked one: step 2
    this.worktrees = undefined;
    this.at = 0;
    this.agent = "omp";
    this.busy = false;
    this.step = "";
    this.error = "";
    this.filter = InputState.new({ placeholder: "filter projects" });
    this.branch = InputState.new({ placeholder: "branch (empty: random)" });
    this.filter.on("change", (_e, cx) => { this.at = 0; cx.notify(); });
    this.filter.on("focus", (_e, cx) => { this.filterFocused = true; cx.notify(); });
    this.filter.on("blur", (_e, cx) => { this.filterFocused = false; cx.notify(); });
    this.branch.on("change", (_e, cx) => { this.error = ""; cx.notify(); });
    this.branch.on("submit", (_e, cx) => this.start(cx));
    this.branch.on("focus", (_e, cx) => { this.branchFocused = true; cx.notify(); });
    this.branch.on("blur", (_e, cx) => { this.branchFocused = false; cx.notify(); });
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      try { this.agent = (await projectsFile()).defaultAgent; } catch {}
      cx.notify();
    });
    const folder = props()?.folder;
    if (typeof folder === "string" && folder) {
      const path = expand(folder, this.userHome).replace(/\/+$/, "");
      this.project = { name: path.split("/").pop(), path };
      this.compact = true;
      this.branch.focus();
      return;
    }
    this.filter.focus();
    cx.spawn(async (cx) => {
      try { await this.load(cx); } catch (error) { this.error = String(error); }
      cx.notify();
    });
  }

  // Step 1's list: folders under ~/projects, then locally configured projects, once each.
  async load(cx) {
    const { projects: entries } = await projectsFile();
    const seen = new Set();
    for (const raw of [...(await reposIn(`${this.userHome}/projects`)), ...entries.map((e) => e.path)]) {
      const path = expand(raw, this.userHome).replace(/\/+$/, "");
      if (seen.has(path)) continue;
      seen.add(path);
      this.projects.push({ name: path.split("/").pop(), path });
    }
    this.projects.sort((a, b) => a.name.localeCompare(b.name));
    cx.notify();
    // One branch read per project, kept here: a failed read still lists a repo, dim and without one.
    for (const p of this.projects) {
      const r = await git(p.path, ["branch", "--show-current"]);
      p.branch = r.ok && r.out ? r.out : null;
      p.repo = r.ok || (await git(p.path, ["rev-parse", "--git-dir"])).ok;
    }
    cx.notify();
  }

  shown() {
    const f = this.filter.value().trim().toLowerCase();
    return this.projects.filter((p) => !f || p.name.toLowerCase().includes(f));
  }

  close() {
    closeOverlay(props().overlay);
  }

  pick(cx) {
    const p = this.shown()[this.at];
    if (!p || p.repo === false || this.project) return;
    this.project = p;
    this.error = "";
    this.worktrees = undefined;
    // Step 1's input goes with its frame, so the branch field takes the keyboard on the next one.
    this.handle.focus();
    cx.timer.after(100, () => this.branch.focus());
    cx.notify();
    cx.spawn(async (cx) => {
      try { this.worktrees = await checkouts(p.path); } catch (error) { this.error = String(error); }
      cx.notify();
    });
  }

  // Picking a checkout goes to the space already showing it, or makes one.
  open(w) {
    if (!w) return;
    this.close();
    const space = spaces().find((s) => s.folder === w.path);
    if (space) run("space.select", { id: space.id });
    else run("space.new", { folder: w.path });
  }

  start(cx) {
    if (this.busy || !this.project) return;
    cx.spawn(async (cx) => this.create(cx));
  }

  // Any failure reports inline; one after the worktree exists leaves it alone.
  async create(cx) {
    this.error = "";
    this.busy = true;
    this.step = "";
    cx.notify();
    try {
      const step = (text) => { this.step = text; cx.notify(); };
      await createWorktree({ repo: this.project.path, typed: this.branch.value(), agent: this.agent }, step, cx);
      this.busy = false;
      this.close();
    } catch (error) {
      this.busy = false;
      this.step = "";
      this.error = error?.message || String(error) || "Something went wrong.";
      cx.notify();
    }
  }

  cycleAgent(by) {
    const i = AGENTS.indexOf(this.agent);
    this.agent = AGENTS[(i + by + AGENTS.length) % AGENTS.length];
  }

  key(e, cx) {
    if (e.key === "escape") return this.close();
    if (this.busy) return;
    if (this.project) {
      // Tab and shift-tab pick the agent; the branch field takes enter and the rest.
      if (e.key !== "tab") return;
      this.cycleAgent(e.modifiers?.shift ? -1 : 1);
    } else {
      const n = this.shown().length;
      if (e.key === "enter") this.pick(cx);
      else if ((e.key === "down" || e.key === "up") && n) this.at = (this.at + (e.key === "down" ? 1 : n - 1)) % n;
      else return;
    }
    cx.stop_propagation();
    cx.notify();
  }

  frame(t) {
    return v_flex()
      .id("project")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .p(this.compact ? 12 : 16)
      .gap(this.compact ? 8 : 10)
      .bg(t.popover)
      .text_size(13);
  }

  renderPick(t) {
    const rows = this.shown();
    const row = (p, i) => {
      const on = i === this.at;
      return h_flex()
        .id(`pr-${i}`)
        .flex_none()
        .h(34)
        .px(10)
        .gap(8)
        .items_center()
        .rounded(7)
        .cursor_pointer()
        .when(on, (el) => el.bg(t.selected))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => { this.at = i; this.pick(cx); })
        .child(div().flex_1().min_w(0).truncate().text_color(p.repo === false ? t.dim : t.foreground).child(p.name))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(p.branch || (p.repo === undefined ? "…" : "—")));
    };
    return this.frame(t)
      .child(h_flex().child(div().flex_1().font_semibold().text_color(t.foreground).child("Pick a project")))
      .child(Input.new(this.filter).h(32).px(10).items_center().rounded(6).border(1).border_color(this.filterFocused ? t.accent : t.input).bg(t.background).text_color(t.foreground))
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(0)
          .child(
            v_flex()
              .id("pr-list")
              .size_full()
              .overflow_y_scroll()
              .children(rows.map(row))
              .when(rows.length === 0, (el) => el.child(div().p(10).text_color(t.dim).child("No matching projects."))),
          )
          .child(Scrollbar.vertical("pr-list").absolute().inset_0()),
      )
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .child(h_flex().justify_end().text_size(11).text_color(t.dim).child("↑↓ choose · ↵ pick · esc close"));
  }

  // The agent chips and the gear that opens the agent settings.
  agents(t) {
    const chip = (key) => {
      const on = key === this.agent;
      return div()
        .id(`agent-${key}`)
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
        .on_click((_e, cx) => { this.agent = key; cx.notify(); })
        .child(key);
    };
    return h_flex()
      .gap(6)
      .items_center()
      .children(AGENTS.map(chip))
      .child(div().flex_1())
      .child(
        div()
          .id("agent-settings")
          .flex_none()
          .size(24)
          .flex()
          .items_center()
          .justify_center()
          .rounded(6)
          .cursor_pointer()
          .text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Agent settings")
          .on_click(() => openOverlay({ mod: "agent-settings", kind: "dialog" }))
          .child(svg("mods/workspace-chrome/settings.svg").size(14)),
      );
  }

  // The branch field, the agents, and what's happening or went wrong.
  form(t) {
    return [
      Input.new(this.branch).h(32).px(10).items_center().rounded(6).border(1).border_color(this.branchFocused ? t.accent : t.input).bg(t.background).text_color(t.foreground),
      this.agents(t),
      ...(this.error ? [div().text_color(t.blocked).text_size(12).child(this.error)] : []),
      h_flex()
        .justify_end()
        .text_size(11)
        .text_color(t.dim)
        .gap(6)
        .when(this.busy, (el) => el.child(div().frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)))
        .child(this.busy ? this.step || "working…" : "↵ create · tab agent · esc close"),
    ];
  }

  renderBranch(t) {
    const row = (w, i) =>
      h_flex()
        .id(`wt-${i}`)
        .flex_none()
        .h(32)
        .px(10)
        .gap(8)
        .items_center()
        .rounded(7)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(() => this.open(w))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(w.branch ?? "detached"))
        .when(w.main, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("main checkout")))
        .when(!w.main && w.at > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(ago(w.at))));
    return this.frame(t)
      .child(div().flex_none().min_w(0).truncate().font_semibold().text_color(t.foreground).child(this.project.name))
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(0)
          .child(
            v_flex()
              .id("wt-list")
              .size_full()
              .overflow_y_scroll()
              .children((this.worktrees ?? []).map(row))
              .when(this.worktrees === undefined, (el) => el.child(div().p(10).text_color(t.dim).child("…")))
              .when(this.worktrees?.length === 0, (el) => el.child(div().p(10).text_color(t.dim).child("No worktrees yet."))),
          )
          .child(Scrollbar.vertical("wt-list").absolute().inset_0()),
      )
      .children(this.form(t));
  }

  renderCompact(t) {
    return this.frame(t)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_none().text_color(t.dim).child("New worktree in"))
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(this.project.name)))
      .children(this.form(t));
  }

  render(cx) {
    const t = theme();
    if (this.compact) return this.renderCompact(t);
    return this.project ? this.renderBranch(t) : this.renderPick(t);
  }
}
