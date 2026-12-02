// Spaces as rows: the space's name over where it lives and its branch, then its
// agent state and the digit that jumps there. Blocked and done come first, then
// working; idle spaces go by frecency, most-picked first. Type to filter (tab
// names included): "/" or any letter leaves the digit keys and hands the keyboard
// to the field; Esc clears it, then closes.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { spaces, panes, run, theme, props, closeOverlay, home, shared, setShared } from "herdr";

const STATE = { blocked: "needs you", done: "finished", working: "working", idle: "idle" };
// Attention first (blocked before done), then running, then quiet.
const RANK = { blocked: 0, done: 1, working: 2, idle: 3 };
const ROW = 32;

// Frecency: a space picked from here gains a point, and points halve every
// HALF_LIFE. It only orders the idle group; attention and running keep their
// own order. Kept in shared state so it survives a restart.
const FRECENCY = "my-picker.frecency";
const HALF_LIFE = 7 * 24 * 3600 * 1000;

function frecency(id) {
  const e = shared(FRECENCY)?.[id];
  if (!e) return 0;
  const age = Date.now() - (e.at ?? 0);
  return e.score ? e.score * Math.pow(0.5, Math.max(0, age) / HALF_LIFE) : 0;
}

// One more point for a pick, and its clock resets. Entries for spaces that are gone,
// or unused for a long time, drop out.
function score(id, live) {
  const all = {};
  const now = Date.now();
  for (const [k, e] of Object.entries(shared(FRECENCY) ?? {})) {
    if (!e?.score || !live.has(k) || now - (e.at ?? 0) > HALF_LIFE * 6) continue;
    all[k] = e;
  }
  all[id] = { score: (all[id]?.score ?? 0) + 1, at: now };
  setShared(FRECENCY, all);
}

// Where a space is now: its first terminal's live folder, else the folder it was
// made in. A space made from a worktree can be cd'd anywhere by now, and Herdr's
// own sidebar goes by the live folder too.
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

// The part a row shows under its name: a worktree under "<...>/worktrees/<repo>/<leaf>"
// reads "repo/leaf" (the repo is what it was cut from); anything else is its
// home-relative folder. Herdr uses ~/.herdr/worktrees and other tools use their own
// prefix, so only the "worktrees" segment decides. A tool's uuid leaf (t3-<hex>) names
// nothing, so the repo alone is enough.
function whereOf(folder) {
  const full = (folder ?? "").replace(/\/+$/, "");
  const parts = full.split("/").filter(Boolean);
  const at = parts.lastIndexOf("worktrees");
  if (at >= 0 && at + 2 < parts.length) {
    const repo = parts[at + 1];
    const raw = parts[parts.length - 1];
    if (/^[a-z0-9]+-[0-9a-f]{8}(?:-[0-9a-f]+)+$/i.test(raw)) return repo;
    return raw === repo ? repo : `${repo}/${raw}`;
  }
  const h = home().replace(/\/+$/, "");
  return (full === h ? "~" : full.startsWith(h + "/") ? `~/${full.slice(h.length + 1)}` : full) || "~";
}

// The branch of the space's live folder, when it is a git checkout.
function branchOf(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.branch)?.branch ?? s.branch ?? null;
}

export default class MyPicker extends View {
  init(_props, cx) {
    this.filter = "";
    this.editing = false;
    // Opens on where you are: the active space, wherever it sorts.
    this.at = null;
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: "Filter spaces…" });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      this.at = this.first();
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.go(this.rows()[this.at], cx));
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  close() {
    closeOverlay(props().overlay);
  }

  // Spaces in display order, each with the label parts its row draws.
  rows() {
    const f = this.filter.trim().toLowerCase();
    // panes() copies every pane, so read it once for the whole list.
    const ps = panes();
    const list = spaces()
      .map((w) => {
        const folder = place(w, ps);
        const where = whereOf(folder);
        const branch = branchOf(w, ps);
        // Herdr's name for the space (a name someone gave it, else the folder it was
        // made from). The branch goes on the line below.
        const title = w.name;
        const state = w.status ?? "idle";
        return { kind: "space", w, title, where, branch, folder, state, frec: frecency(w.id) };
      })
      // Tab names are searchable too: the agent you are after is named in a tab,
      // not in its space.
      .filter((r) => !f || [r.title, r.where, r.state, r.w.name, ...r.w.tabs.map((c) => c.name)].join(" ").toLowerCase().includes(f))
      // State first. Within the idle group the spaces picked from here come first,
      // most-used first; between groups frecency never reorders.
      .sort((a, b) => {
        const rank = RANK[a.state] - RANK[b.state];
        if (rank) return rank;
        return a.state === "idle" ? b.frec - a.frec || a.w.index - b.w.index : a.w.index - b.w.index;
      })
      // Digits follow the drawn order: "2" is always the second row.
      .map((r, index) => ({ ...r, index }));
    return [...list, { kind: "new" }, { kind: "space-new" }];
  }

  first() {
    return Math.max(0, this.rows().findIndex((r) => r.kind === "space" && r.w.active));
  }

  go(r, cx) {
    if (!r) return;
    this.close();
    if (r.kind === "space") {
      score(r.w.id, new Set(spaces().map((s) => s.id)));
      run("space.select", { id: r.w.id });
    } else if (r.kind === "new") run("tab.new");
    else if (r.kind === "space-new") run("space.new");
    cx?.notify();
  }

  edit(cx, seed) {
    this.editing = true;
    this.input.set_value(seed);
    this.filter = seed;
    this.at = this.first();
    this.input.focus();
    cx.notify();
  }

  stopEditing(cx) {
    this.input.set_value("");
    this.input.blur();
    this.filter = "";
    this.editing = false;
    this.at = this.first();
    this.handle.focus();
    cx.notify();
  }

  glyph(t, state) {
    if (state === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900);
    return div().w(12).flex_none().text_color(t[state] ?? t.dim).child(state === "idle" ? "○" : "●");
  }

  render() {
    const t = theme();
    const rows = this.rows();
    const pickable = rows;
    // First render: put the cursor on the space you are in, not on row 1.
    if (this.at === null) this.at = this.first();
    if (this.at >= pickable.length) this.at = Math.max(0, pickable.length - 1);
    const sel = pickable[this.at];
    // Only ask for a scroll when the selection moved; a request on every frame
    // fights the wheel.
    const key = sel?.w?.id ?? sel?.kind;
    if (key !== this.revealed) {
      this.revealed = key;
      this.scroll.scroll_to_item(this.at);
    }

    // The line under the title: where it lives, and the branch when the title is a
    // name rather than the branch. Never a repeat of the title.
    const sub = (r) => {
      const title = r.title.toLowerCase();
      const bits = [r.where, r.branch ?? ""].filter((p) => p && p.toLowerCase() !== title);
      return bits.filter((p, i) => bits.indexOf(p) === i).join("  ·  ");
    };

    const row = (r, i) => {
      const on = r === sel;
      const common = h_flex()
        .id(`mp-${r.kind}-${r.w?.id ?? i}`)
        .mx(4)
        .px(10)
        .h(ROW + 12)
        .rounded(7)
        .gap(10)
        .items_center()
        .cursor_pointer()
        .when(on, (el) => el.bg(t.hover))
        .hover((s) => s.bg(t.hover))
        .when(r.kind === "space", (el) => el.tooltip(r.folder ?? r.w.folder))
        .on_click((_e, cx) => this.go(r, cx));
      if (r.kind !== "space") {
        return common.text_color(t.muted)
          .child(div().w(12).flex_none().child("+"))
          .child(div().flex_1().child(r.kind === "new" ? "new tab" : "new space"));
      }
      const digit = r.index < 9 ? String(r.index + 1) : "";
      const dir = sub(r);
      return common
        .child(this.glyph(t, r.state))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(1)
            .child(div().truncate().text_color(r.w.active ? t.foreground : t.muted).when(r.w.active, (d) => d.font_semibold()).child(r.title))
            .when(Boolean(dir), (el) => el.child(div().truncate().text_ellipsis_middle().text_size(11).text_color(t.dim).child(dir))),
        )
        .child(div().w(64).flex_none().text_right().text_size(11).text_color(r.state === "idle" ? t.dim : (t[r.state] ?? t.dim)).child(STATE[r.state] ?? ""))
        .child(div().w(14).flex_none().text_right().text_size(11).text_color(on ? t.foreground : t.dim).child(digit));
    };

    return v_flex()
      .id("my-picker")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(18)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (this.editing) {
          if (k === "escape") {
            cx.stop_propagation();
            this.stopEditing(cx);
          }
          return;
        }
        if (k === "escape") return this.close();
        if (k === "down" || k === "up") {
          const n = pickable.length;
          if (!n) return;
          this.at = k === "down" ? (this.at + 1) % n : (this.at + n - 1) % n;
        } else if (k === "enter") {
          this.go(sel, cx);
          return;
        } else if (/^[1-9]$/.test(k)) {
          const target = pickable.find((r) => r.kind === "space" && r.index === Number(k) - 1);
          if (target) this.go(target, cx);
          return;
        } else if (k === "/" && !e.modifiers.platform && !e.modifiers.control && !e.modifiers.alt) {
          cx.stop_propagation();
          this.edit(cx, "");
          return;
        } else if (k.length === 1 && !e.modifiers.platform && !e.modifiers.control && !e.modifiers.alt) {
          cx.stop_propagation();
          this.edit(cx, k);
          return;
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex()
          .items_center()
          .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child("Go to…"))
          .child(
            div()
              .id("mp-esc")
              .px(6)
              .py(2)
              .rounded(5)
              .text_size(11)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.close())
              .child("Esc"),
          ),
      )
      .child(
        h_flex()
          .h(36)
          .flex_none()
          .px(10)
          .gap(8)
          .items_center()
          .rounded(9)
          .border_1()
          .border_color(this.editing ? t.accent : t.border)
          .bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(15).text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)),
      )
      .child(
        v_flex()
          .id("mp-list")
          .h(Math.min(640, rows.length * (ROW + 12)))
          .min_h(0)
          .overflow_y_scrollbar()
          .track_scroll(this.scroll)
          .children(rows.map(row)),
      );
  }
}
