// Cloned from herdr-powertools' tabs-names (stefanoginella/herdr-powertools, Apache-2.0),
// itself modified from Herdr's sheet-tabs 0.1.19. Adds PRs, Worktrees and Diff controls.

import { View, div, svg, image } from "gpui-kit";
import { Button, h_flex, Scrollbar, ScrollHandle } from "gpui-base";
// names: appHome, readTextFile, focused, nextCommand and notify serve the Editor button and the key commands.
import { appHome, readTextFile, focused, nextCommand, notify, spaces, panes, checking, run, openOverlay, theme, window, shared, setShared, layout, settings, exec } from "herdr";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "./sidebar.js";
// names: made-up tab names while shared `names.hidden` is on.
import * as alias from "./alias.js";


// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const TAB_HEIGHT = 35;

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// Black or white text, whichever reads better on a program's background.
function inkOn(hex) {
  const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map(i => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map(i => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

function shownPanel(panel, body) {
  return panel && !panel.hidden ? body?.active ?? null : null;
}

function savedPanels() {
  try {
    const panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) return panels;
  } catch {}
  return {};
}

// names: each toolbar button's width with its label (its padding, icon, gap and text at 12.5 px),
// and with only its icon, so the squeeze makes room for Power Tools' extra buttons.
const TOOL_WIDTH = { editor: 71, files: 64, search: 78, git: 54, changes: 86, prs: 62, worktrees: 100, diff: 62 };
const TOOL_ICON_WIDTH = 32;
const EDITOR_GAP = 4;
// The shown tab's diffr pane, if it has one.
function diffPane() {
  const tab = spaces().find(p => p.active)?.tabs.find(c => c.active);
  return tab ? panes().find(p => p.tab === tab.id && p.mod === "diffr") ?? null : null;
}
const DRAG_FROM = 4;
const DRAG_DIM = 0.4;

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    // names: the tab held, for the drag's feedback: { id, x, y } where it was pressed (window px);
    // `moving` once the pointer left that spot; `gap`, where it would land (0: before the first
    // tab, the tab count: after the last; null: nowhere, a release there moves nothing); `pane`,
    // the pane that had the keyboard, given it back at the end. `keys` holds the keyboard while it
    // moves, for Escape: the row itself never does, or a click on it would take it from the pane.
    this.drag = null;
    this.keys = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    // names: Hide Names can also be installed without File Editor.
    if (!checking()) cx.spawn(async cx => {
      this.hasEditor = await readTextFile(`${appHome()}/mods/file-editor/mod.json`).then(text => text != null, () => false);
      if (this.hasEditor) cx.notify();
      for (;;) {
        const command = await nextCommand();
        if (command === "toggle-git") this.togglePanel("git", cx);
        else if (command === "review") this.togglePanel("prs", cx);
        else if (command === "worktrees") this.togglePanel("worktrees", cx);
        else if (command === "diff") this.toggleDiff(cx);
        else if (this.hasEditor && (command === "toggle-editor" || command === "open-editor")) this.editorAction(focused()?.tab, command);
      }
    });
  }

  // names: the editor restores its files from localStorage keyed by { tab }.
  editorAction(tab, command) {
    const here = panes().filter(p => p.tab === tab);
    const editor = here.find(p => p.mod === "file-editor");
    if (editor) {
      if (command === "open-editor") return run("pane.focus", { pane: editor.pane });
      // Herdr closes the tab when its last pane closes. Keep its editor session reachable.
      if (here.length === 1) return notify({ title: "File Editor is the only pane", body: "Split the tab to keep it open when closing the editor." });
      return run("pane.close", { pane: editor.pane });
    }
    const beside = here.find(p => p.focused) ?? here[0];
    if (beside) run("pane.split", { pane: beside.pane, direction: "right", mod: "file-editor", props: { tab } });
  }

  // names: the toolbar and the Git shortcut use the same panel switch. Search opens
  // through `project-search`, which takes the keyboard; Git is the Changes slot's `git-panel`.
  togglePanel(id, cx) {
    const root = layout(), panel = findNode(root, "panel"), body = findNode(panel, "panel-body");
    if (!body) return;
    if (id === "git") {
      const enabled = shared("workspace.panels") ?? ["files", "changes"];
      if (!enabled.includes("changes") || findNode(body, "changes")?.content?.mod !== "git-panel") return;
      id = "changes";
    }
    const space = spaces().find(p => p.active);
    if (shownPanel(panel, body) === id) this.choosePanel(space, null, cx);
    else if (id === "search") run("project-search.open");
    else this.choosePanel(space, id, cx);
  }

  savePanel(space, value) {
    const panels = savedPanels();
    if (checking() || panels[space] === value) return;
    localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: value }));
  }

  // names: back-and-forward puts a step's panel back 300 ms after its space switch; the 1 s
  // `pending` window below keeps this restore from recording the state it is replacing.
  showPanel(value, cx) {
    const pending = { want: value };
    this.pending = pending;
    // The commands and a reset can both land before the next paint.
    cx.timer.after(1000, cx => {
      if (this.pending !== pending) return;
      this.pending = null;
      cx.notify();
    });
    if (value) {
      run("layout.select", { stack: "panel-body", child: value });
      run("layout.show", { id: "panel" });
    } else {
      run("layout.hide", { id: "panel" });
    }
  }

  choosePanel(space, value, cx) {
    if (space) this.savePanel(space.id, value);
    // A panel and the tab's diffr pane share the right side; opening one closes the other.
    const diff = value && diffPane();
    if (diff) run("pane.close", { pane: diff.pane });
    this.showPanel(value, cx);
  }

  // Closes the shown tab's diffr pane, or opens one on the repo of the focused
  // terminal (else the space's folder), split from the tab's agent.
  toggleDiff(cx) {
    const open = diffPane();
    if (open) { run("pane.close", { pane: open.pane }); return; }
    const space = spaces().find(p => p.active), tab = space?.tabs.find(c => c.active);
    if (!space || !tab) return;
    const f = focused(), here = panes().find(p => p.pane === f?.pane);
    const folder = here?.terminal && here.cwd && space.tabs.some(c => c.id === here.tab) ? here.cwd : space.folder;
    const agent = panes().find(p => p.tab === tab.id && p.terminal && p.program?.agent);
    cx.spawn(async (cx) => {
      const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on: space.machine }).catch(() => null);
      const root = top?.code === 0 ? top.stdout.trim() : "";
      if (!root) { notify({ title: "Not a git repo", body: folder, level: "warning" }); return; }
      this.choosePanel(space, null, cx);
      run("pane.split", { direction: "right", ...(agent ? { pane: agent.pane } : {}), mod: "diffr", props: { cwd: root } });
    });
  }

  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    // Only on a switch from rail, or while hidden: a visible sidebar being dragged narrow is the user's.
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  // names: the drag's feedback, from here to release(). A press on a tab only arms a drag; it
  // starts once the pointer has moved DRAG_FROM px with the button held (stir()), and only then
  // is anything drawn differently. It ends with a release over a tab (release()), and with no
  // move on a release anywhere else (ended()), Escape, a press elsewhere, or a move with the
  // button no longer held (a release outside the window, never seen).
  stir(e, cx) {
    const d = this.drag;
    if (!d || d.moving) return;
    const zoom = Number(settings()?.zoom) || 1;
    if (Math.hypot(e.position.x - d.x, e.position.y - d.y) <= DRAG_FROM * zoom) return;
    d.moving = true;
    d.pane = focused()?.pane ?? null;
    this.keys.focus();
    cx.notify();
  }

  aim(gap, cx) {
    const d = this.drag;
    if (!d?.moving || d.gap === gap) return;
    d.gap = gap;
    cx.notify();
  }

  // The pointer is over the tab at `i`: the gap on the side of its middle it is on, unless the
  // dragged tab would stay where it is.
  over(e, i, shown, cx) {
    const d = this.drag;
    if (!d?.moving) return;
    d.hit = true;
    const from = shown.findIndex(tab => tab.id === d.id);
    let gap = i + (e.local_position.x >= e.bounds.width / 2 ? 1 : 0);
    if (from < 0 || gap === from || gap === from + 1) gap = null;
    this.aim(gap, cx);
  }

  // Ends the drag with no move, and gives the keyboard back to the pane that had it.
  still(cx) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    if (!d.moving) return;
    if (this.keys.is_focused() && d.pane) {
      run("pane.focus", { pane: d.pane });
      if (panes().some(p => p.pane === d.pane && p.mod === "file-editor")) run("file-editor.focus");
    }
    cx.notify();
  }

  // A release over a tab: a drag lands at its gap ("1 = first" for tab.move: the gap counts the
  // tab itself while it is still before it). Without a drag it is a click, which selects the tab
  // pressed (or this one, when no tab was), as before.
  release(c, shown, cx) {
    const from = this.pressed; this.pressed = null;
    const d = this.drag;
    if (d?.moving) {
      const at = shown.findIndex(tab => tab.id === d.id);
      this.still(cx);
      if (at >= 0 && d.gap !== null) run("tab.move", { id: d.id, index: d.gap > at ? d.gap : d.gap + 1 });
      return;
    }
    this.drag = null;
    if (!from || from === c.id) run("tab.select", { id: c.id });
  }

  // The left button went up anywhere in the window. Herdr's window observers run before the
  // bubble handlers of the same release, so this ends the drag a step later, once a tab's
  // release() has had it (as file-explorer's ended()).
  ended(cx) {
    const d = this.drag;
    if (d) cx.timer.after(0, cx => { if (this.drag === d) { this.pressed = null; this.still(cx); } });
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The first space follows the saved layout clicks. Only a space switch
  // restores a panel from the tab row's own store.
  syncPanel(space, panel, body, enabled, cx) {
    if (!space || !panel) return;
    const now = shownPanel(panel, body);
    const stored = savedPanels()[space.id];
    if (space.id !== this.space) {
      const switching = this.space !== undefined;
      this.space = space.id;
      this.pending = null;
      const want = enabled.includes(stored) ? stored : null;
      if (switching && want !== now) {
        this.showPanel(want, cx);
        return;
      }
    }
    if (this.pending && this.pending.want !== now) return;
    this.pending = null;
    // Keep choices for panels available in a different composition.
    if (now !== null || typeof stored !== "string" || enabled.includes(stored)) {
      this.savePanel(space.id, now);
    }
  }

  render(cx) {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const hidden = shared("names.hidden") === true; // names:
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    const allPanes = panes();
    const root = layout(), sidebar = findNode(root, SIDEBAR.id), w = window();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    // With the sidebar gone the sheet would touch the window's edge: give it the same margin as on the right.
    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden))
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    // names: the Power Tools panel has a Search child and Git in the Changes slot,
    // and Editor (with File Editor installed and a tab selected) toggles a pane left of Files.
    const search = findNode(body, "search")?.content?.mod === "project-search";
    const git = findNode(body, "changes")?.content?.mod === "git-panel";
    const editor = Boolean(this.hasEditor && selected);
    const editorOpen = editor && allPanes.some(p => p.tab === selected && p.mod === "file-editor");
    const diffOn = Boolean(diffPane());
    const tools = [
      editor && "editor",
      enabled.includes("files") && "files",
      search && "search",
      enabled.includes("changes") && (git ? "git" : "changes"),
      "prs",
      "worktrees",
      "diff",
    ].filter(Boolean);
    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    const captions = w?.buttons ? 3 * (windows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 : captions;
    const tabRoom = rowWidth - left - right - restore - captionWidth - 28;
    // Keep room for the active tab before giving any of it to the panels.
    // names: the widths are Power Tools' buttons (see TOOL_WIDTH), not only Files and Changes.
    const gap = editor ? EDITOR_GAP : 0;
    const panelWidths = tools.reduce((sum, tool) => sum + TOOL_WIDTH[tool], gap);
    const iconWidths = tools.length * TOOL_ICON_WIDTH + gap;
    const panelLabels = tabRoom >= 110 + panelWidths;
    const panelIcons = panelLabels || tabRoom >= 110 + iconWidths;
    const tabWidth = tabRoom - (panelLabels ? panelWidths : panelIcons ? iconWidths : 0);
    const narrowTab = tabWidth < 145;

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, icon, label, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, el => el.bg(t.raised)).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(action).child(icon);
    // A full-screen program that paints its own background (black, say) fills the sheet under the
    // active tab: the tab takes that color too, so it still reads as part of the sheet.
    const onSheet = allPanes.filter(p => p.tab === selected);
    const sheetColor = (onSheet.find(p => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const foot = side => svg(`mods/power-tabs/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetColor ?? t.background);
    // names: the drag's feedback (see stir()).
    const moving = Boolean(this.drag?.moving);
    const dragged = moving ? this.drag.id : null;
    const landing = moving ? this.drag.gap : null;
    const marker = () => div().absolute().top(6).w(2).h(TAB_HEIGHT - 12).rounded(1).bg(t.accent);
    const item = (c, i) => {
      const lead = allPanes.find(p => p.tab === c.id && p.program?.agent) ?? allPanes.find(p => p.tab === c.id);
      const program = lead?.program;
      // names: a tab's number and a bare program's name stay; the rest is made up.
      const name = hidden ? alias.label(label(c, lead), program?.name) : label(c, lead);
      const programSheet = c.active && sheetColor;
      const ink = c.active ? sheetInk ?? t.foreground : t.muted;
      const squeeze = c.active && narrowTab;
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .when(c.active, el => el.bg(sheetColor ?? t.background).font_medium()
          .when(Number.isFinite(tabWidth), tab => tab.max_w(Math.max(0, tabWidth - (compact ? 0 : 18))).tooltip(name)))
        .when(!programSheet, el => el.hover(s => s.bg(t.hover)))
        // names: a dragged tab that isn't the sheet's keeps a slab under it, so it reads as held.
        .when(!c.active && dragged === c.id, el => el.bg(t.selected))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation(); this.pressed = c.id;
          // names: arms the drag (stir() starts it); a drag left behind ends first.
          this.still(cx);
          this.drag = { id: c.id, x: e.position.x, y: e.position.y, moving: false, gap: null, hit: false, pane: null };
          if (e.click_count === 2) run("tab.rename", { id: c.id });
        })
        // names: the drop lands at the gap drawn (release()), not on the tab released over.
        .on_mouse_up("left", (_e, cx) => this.release(c, shown, cx))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(c.active ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(!squeeze && Boolean(c.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(!squeeze && (c.status === "blocked" || c.status === "done"), el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active && !squeeze, el => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover(s => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(c.active && !compact, el => el.px(9))
        // names: the dragged tab fades, feet and all, as if lifted out of the row; the gap it
        // would land in is an accent line. over() finds the gap from the pointer.
        .opacity(dragged === c.id ? DRAG_DIM : 1).transition("opacity", { duration: 120, easing: "ease-out" })
        .when(moving, el => el.on_mouse_move((e, cx) => this.over(e, i, shown, cx)))
        .when(landing === i, el => el.child(marker().left(i === 0 ? 0 : -1)))
        .when(landing === shown.length && i === shown.length - 1, el => el.child(marker().right(0)))
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .child(tab)
        .when(c.active && !compact, el => el.child(foot("left").left(0)))
        .when(c.active && !compact, el => el.child(foot("right").right(0)));
    };
    this.syncPanel(space, panel, body, [...enabled, "prs", "worktrees"], cx);
    // names: Editor toggles a pane, while Files, Search and Git switch the side panel through togglePanel().
    const toolButton = (id, label, icon, on, click, tip) => h_flex().id(id).h(28).px(9).gap(6).flex_none().items_center().rounded(7)
      .accessibility_label(label).when(Boolean(tip) || !panelLabels, el => el.tooltip(tip ?? label))
      .text_size(12.5).when(on, el => el.bg(t.selected)).text_color(on ? t.foreground : t.muted)
      .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
      .on_click(click).child(svg(icon).size(14)).when(panelLabels, el => el.child(label));
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return toolButton(`panel-${id}`, label, icon, on, (_e, cx) => this.togglePanel(id, cx));
    };
    const windowIcon = name => svg(`mods/power-tabs/win-${name}.svg`).size(windows && !compact ? 16 : 14);
    const captionSize = compact ? 20 : windows ? 28 : 22;
    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      // names: the move also starts the drag (stir()), and outside the row nothing is aimed at;
      // without the button held, the drag ends with no move.
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") { this.pressed = null; this.still(cx); return; }
        this.stir(e, cx);
        const l = e.local_position, b = e.bounds;
        if (l.x < 0 || l.y < 0 || l.x >= b.width || l.y >= b.height) this.aim(null, cx);
      })
      // names: over the row but not over a tab (the + button, the toolbar, empty space): nowhere.
      .when(moving, el => el.on_mouse_move((_e, cx) => { const d = this.drag; if (!d?.moving) return; if (!d.hit) this.aim(null, cx); d.hit = false; }))
      // names: a release in the row that no tab took, and any press that didn't start the drag,
      // end it with no move; a release elsewhere in the window too, a step later (ended()).
      .on_mouse_up("left", (_e, cx) => { this.pressed = null; this.still(cx); })
      .on_window_mouse_up("left", (_e, cx) => this.ended(cx))
      .on_mouse_down("left", (_e, cx) => this.still(cx))
      .on_mouse_down_out((_e, cx) => this.still(cx))
      .when(moving, el => el.cursor_grabbing())
      // names: holds the keyboard while a tab is dragged, for Escape. Not under the pointer, so a
      // click never focuses it.
      .child(div().id("tab-drag-keys").absolute().size(0).track_focus(this.keys).on_key_down((e, cx) => {
        if (e.key !== "escape" || !this.drag?.moving) return;
        cx.stop_propagation();
        this.pressed = null;
        this.still(cx);
      }))
      .on_scroll_wheel(e => this.wheel(e))
      .when(Boolean(sidebar?.hidden), el => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .child(div().relative().flex_initial().min_w(0).h_full()
        .child(h_flex().id("tab-scroll").h_full().items_end().overflow_x_scroll().track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
          .children(shown.map(item)))
        .when(shown.length > 0, el => el.child(Scrollbar.horizontal("tab-scroll").viewport_from_layout().absolute().top(6).left(0).right(0).h(9))))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        // names: Editor, then Files, Search and Git (Changes when the slot holds Herdr's own panel).
        .when(panelIcons && editor, el => el.child(toolButton("toggle-editor", "Editor", "mods/workspace-chrome/square-pen.svg", editorOpen,
          () => this.editorAction(selected, "toggle-editor"), editorOpen ? "Close this tab’s file editor" : "Open this tab’s file editor").mr(EDITOR_GAP)))
        .when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(panelIcons && search, el => el.child(panelButton("search", "Search", "mods/workspace-chrome/search.svg")))
        .when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", git ? "Git" : "Changes", "mods/changes/changes.svg")))
        .when(panelIcons, el => el.child(panelButton("prs", "PRs", "mods/review/review.svg")))
        .when(panelIcons, el => el.child(panelButton("worktrees", "Worktrees", "mods/workspace-chrome/git-branch.svg")))
        .when(panelIcons, el => el.child(toolButton("diff", "Diff", "mods/workspace-chrome/git-compare.svg", diffOn,
          (_e, cx) => this.toggleDiff(cx), "Review this tab's changes in diffr")))
        .when(w?.buttons, el => el.child(h_flex().ml(compact ? 0 : 16).gap(compact ? 4 : 8).flex_none()
          .child(button("minimize", windowIcon("min"), "Minimize", () => run("window.minimize"), !windows, captionSize))
          .child(button("maximize", windowIcon(w.maximized ? "restore" : "max"), w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), !windows, captionSize))
          .child(button("close-window", windowIcon("close"), "Close window", () => run("window.close"), !windows, captionSize)))));
  }
}
