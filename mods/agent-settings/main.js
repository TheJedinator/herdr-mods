// Default agent dialog: pick which agent new projects start with.
// Saved as projects.json's "default_agent" (a program key). Up/down choose, enter saves, esc closes.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, theme, knownAgents, appHome, readTextFile, writeTextFile, checking } from "herdr";

const KEYS = ["pi", "omp", "opencode", "claude", "yukon"];
const FALLBACK = "yukon";

const file = () => `${appHome()}/projects.json`;

export default class AgentSettings extends View {
  init(_props, cx) {
    this.agents = undefined; // the known agents from knownAgents(), in KEYS order
    this.current = undefined; // projects.json's default_agent
    this.at = 0;
    this.error = "";
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      try {
        const raw = await readTextFile(file());
        const saved = raw === null ? null : JSON.parse(raw)?.default_agent;
        this.current = KEYS.includes(saved) ? saved : FALLBACK;
        cx.notify();
        const known = await knownAgents();
        this.agents = KEYS.map((k) => known.find((a) => a.key === k)).filter(Boolean);
        this.at = Math.max(0, this.agents.findIndex((a) => a.key === this.current));
      } catch (error) {
        this.agents ??= [];
        this.error = String(error);
      }
      cx.notify();
    });
  }

  close() {
    const id = props()?.overlay;
    if (id != null) closeOverlay(id);
  }

  // Read-modify-write: other keys in projects.json stay as they are.
  pick(agent, cx) {
    if (!agent) return;
    this.current = agent.key;
    this.error = "";
    cx.notify();
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        const raw = await readTextFile(file());
        const data = raw === null ? {} : JSON.parse(raw);
        data.default_agent = agent.key;
        await writeTextFile(file(), `${JSON.stringify(data, null, 2)}\n`, raw);
        this.close();
      } catch (error) {
        this.error = `Could not save: ${error}`;
        cx.notify();
      }
    });
  }

  key(e, cx) {
    const n = this.agents?.length ?? 0;
    if (e.key === "escape") this.close();
    else if (e.key === "enter") this.pick(this.agents?.[this.at], cx);
    else if ((e.key === "down" || e.key === "up") && n) this.at = (this.at + (e.key === "down" ? 1 : n - 1)) % n;
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  row(a, i, t) {
    const on = i === this.at;
    const chosen = a.key === this.current;
    const icon = !a.icon ? div().size(16) : a.tint ? svg(a.icon).size(16).text_color(t.foreground) : image(a.icon).size(16);
    return h_flex()
      .id(`agent-${a.key}`)
      .flex_none()
      .h(38)
      .px(10)
      .gap(10)
      .items_center()
      .rounded(7)
      .cursor_pointer()
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => { this.at = i; this.pick(a, cx); })
      .child(icon)
      .child(div().flex_1().min_w(0).truncate().text_color(a.installed ? t.foreground : t.dim).child(a.name))
      .when(!a.installed, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("not installed")))
      .child(div().flex_none().w(14).text_color(t.accent).child(chosen ? "✓" : ""));
  }

  render(cx) {
    const t = theme();
    return v_flex()
      .id("agent-settings")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .child(
        v_flex()
          .gap(2)
          .child(div().font_semibold().text_color(t.foreground).child("Default agent"))
          .child(div().text_size(12).text_color(t.muted).child("New projects start with this agent.")),
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .gap(2)
          .children((this.agents ?? []).map((a, i) => this.row(a, i, t)))
          .when(this.agents === undefined, (el) => el.child(div().p(10).text_color(t.dim).child("…"))),
      )
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .child(h_flex().justify_end().text_size(11).text_color(t.dim).child("↑↓ choose · ↵ save · esc close"));
  }
}
