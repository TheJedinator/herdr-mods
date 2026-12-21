// One ranked list of what needs you: blocked and finished agents, Slack asks, failed CI, review requests.
// Agents come live from Herdr; GitHub, snippets and Slack from inbox-status via shared "inbox.*" state.
// Adapted from digitaltracer/herdr-plugins cc-inbox (MIT), trimmed for a harness-neutral LLM and no standup.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, spaces, shared, setShared, theme, run, exec } from "herdr";
import { SECTIONS, finish, isDismissed, slackItems, inboxItems, counts, signature, visibleItems } from "./items.js";

const FILTERS = [
  { id: "all", label: "All" },
  { id: "agents", label: "Agents" },
  { id: "slack", label: "Slack" },
  { id: "github", label: "GitHub" },
];

function since(ms) {
  if (!ms) return "";
  const m = Math.floor((Date.now() - ms) / 60_000);
  return m < 1 ? "<1m" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}
const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);
const openUrl = (url) => url && exec("open", [url]);
const slackAction = (op, ids) => setShared("inbox.slack.action", { op, ids, at: Date.now() });
const settings = (patch) => setShared("inbox.settings.update", { patch, at: Date.now() });

function dismiss(address) {
  const kept = agents().filter((a) => a.status === "done" && (a.address === address || isDismissed(shared("inbox.dismissed") ?? {}, a)));
  setShared("inbox.dismissed", Object.fromEntries(kept.map((a) => [a.address, finish(a)])));
}

export default class Inbox extends View {
  init(_props, cx) {
    this.showTicked = false;
    cx.timer.every(60_000, (cx) => cx.notify());
  }

  get filter() { return shared("inbox.filter") ?? "all"; }

  rawItems() {
    const st = shared("inbox.settings") ?? {};
    const tabs = new Map(spaces().flatMap((s) => s.tabs.map((t) => [t.id, t])));
    return inboxItems({
      agents: agents(),
      snippets: shared("inbox.snippets") ?? {},
      dismissed: shared("inbox.dismissed") ?? {},
      timeOf: (tab) => tabs.get(tab)?.changed_at,
      github: shared("inbox.github") ?? {},
      slack: shared("inbox.slack") ?? {},
      slackEnabled: st.slack?.enabled === true,
    });
  }

  actionsFor(i, snoozeLabel) {
    const snooze = i.ticked || i.dismissible ? [] : [{ label: `Snooze ${snoozeLabel}`, tooltip: `Hide until ${snoozeLabel} or until this changes`, run: () => this.snooze(i) }];
    if (i.group !== "slack") return snooze;
    if (i.ticked) return [{ label: "Undo", run: () => slackAction("untick", [i.permalink]) }];
    if (i.ask) return [
      { label: "Done", primary: true, run: () => slackAction("tick", [i.permalink]) },
      { label: "Skip", run: () => slackAction("skip", [i.permalink]) },
      ...snooze,
    ];
    return [{ label: "Seen", run: () => slackAction("tick", [i.permalink]) }, ...snooze];
  }

  snooze(i) {
    const now = Date.now(), min = shared("inbox.settings")?.snoozeMin ?? 240;
    const kept = Object.fromEntries(Object.entries(shared("inbox.snoozed") ?? {}).filter(([, s]) => s.until > now));
    setShared("inbox.snoozed", { ...kept, [i.key]: { until: now + min * 60_000, sig: signature(i) } });
  }

  render() {
    const t = theme();
    const now = Date.now(), snoozed = shared("inbox.snoozed") ?? {};
    const raw = this.rawItems();
    const all = visibleItems(raw, snoozed, now);
    const n = counts(all);
    const nSnoozed = raw.length - all.length;
    const filter = this.filter;
    const slack = shared("inbox.slack") ?? {};
    const st = shared("inbox.settings") ?? {};
    const slackOn = st.slack?.enabled === true, every = st.slack?.everyMin ?? 60;
    const ghEvery = st.github?.everyMin ?? 3, harness = st.llm?.harness ?? "yukon";
    const snoozeMin = st.snoozeMin ?? 240;
    const snoozeLabel = snoozeMin < 60 ? `${snoozeMin}m` : `${snoozeMin / 60}h`;
    const stop = (_e, cx) => cx.stop_propagation();

    const chip = (f) => {
      const on = filter === f.id;
      return h_flex().id(`f-${f.id}`).h(24).px(9).gap(5).items_center().rounded(12).text_size(11.5).border_1()
        .border_color(on ? t.input : t.border).bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover)).on_click(() => setShared("inbox.filter", f.id))
        .child(f.label).child(div().text_color(t.dim).child(String(n[f.id])));
    };

    const button = (a, key) => div().id(key).px(9).py(3).rounded(5).text_size(11.5).font_medium().border_1()
      .border_color(a.primary ? t.solid : t.border).bg(a.primary ? t.solid : t.raised).text_color(a.primary ? t.solid_foreground : t.foreground)
      .hover((s) => s.opacity(0.85)).on_mouse_down("left", stop).tooltip(a.tooltip ?? a.label)
      .on_click((_e, cx) => { cx.stop_propagation(); a.run(); cx.notify(); }).child(a.label);

    const openItem = (i) => {
      if (i.group === "agents") return run("agent.focus", { terminal: i.address });
      if (i.group === "slack") return openUrl(i.permalink);
      if (i.group === "github") return openUrl(i.url);
    };

    const row = (i) => {
      const actions = this.actionsFor(i, snoozeLabel);
      return h_flex().id(i.key).w_full().px(14).py(9).gap(10).items_start().border_b(1).border_color(t.border)
        .hover((s) => s.bg(t.hover)).on_click(() => openItem(i)).opacity(i.ticked ? 0.6 : 1)
        .child(div().w(50).flex_none().mt(1).py(2).rounded(4).bg(t.raised).text_color(t[i.tone] ?? t.muted).text_size(10).font_semibold().text_center().child(i.kind))
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(h_flex().gap(8).items_center()
            .child(div().flex_1().min_w(0).truncate().font_medium().child(i.title))
            .child(div().flex_none().text_size(11).text_color(t.dim).child(since(i.time)))
            .when(Boolean(i.dismissible), (el) => el.child(div().id(`${i.key}-x`).flex_none().p(3).rounded(4).text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground))
              .tooltip("Dismiss").accessibility_label(`Dismiss ${i.title}`).on_mouse_down("left", stop)
              .on_click((_e, cx) => { cx.stop_propagation(); dismiss(i.address); cx.notify(); })
              .child(svg("mods/pane/close.svg").size(11)))))
          .when(Boolean(i.body), (el) => el.child(div().text_size(12).text_color(t.muted).child(i.body)))
          .when(actions.length > 0, (el) => el.child(h_flex().mt(4).gap(6).flex_wrap().children(actions.map((a, k) => button(a, `${i.key}-b${k}`))))));
    };

    const heading = (name) => div().px(14).pt(10).pb(4).text_size(11).font_medium().text_color(t.dim).child(name);
    let body;
    if (filter === "slack" && slackOn) {
      const s = visibleItems(slackItems(slack), snoozed, now);
      const asks = s.filter((i) => i.ask && !i.ticked), fyi = s.filter((i) => !i.ask && !i.ticked), ticked = s.filter((i) => i.ticked);
      body = [
        ...(asks.length ? [heading(`WAITING ON YOU · ${asks.length}`), ...asks.map(row)] : []),
        ...(fyi.length ? [heading(`FYI · ${fyi.length}`), ...fyi.map(row)] : []),
        ...(ticked.length ? [h_flex().px(14).py(10).gap(8).items_center().text_size(12).text_color(t.muted)
          .child(div().flex_1().child(`${ticked.length} closed today`))
          .child(button({ label: this.showTicked ? "Hide" : "Show", run: () => { this.showTicked = !this.showTicked; } }, "sl-show"))
          .child(button({ label: "Clear", run: () => slackAction("clear", []) }, "sl-clear")),
          ...(this.showTicked ? ticked.map(row) : [])] : []),
      ];
    } else {
      const shown = filter === "all" ? all : all.filter((i) => i.group === filter);
      body = SECTIONS.flatMap((name, s) => {
        const rows = shown.filter((i) => i.section === s);
        return rows.length ? [heading(name), ...rows.map(row)] : [];
      });
    }

    const sweep = slack.running ? "Slack: sweeping your DMs and mentions…"
      : slack.error ? `Slack sweep failed: ${slack.error}`
      : slack.lastAt ? `Slack swept ${clock(slack.lastAt)} · next ${clock(slack.lastAt + every * 60_000)}` : "Slack not swept yet";

    return v_flex().id("inbox").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(v_flex().flex_none().px(14).pt(10).pb(8).gap(8).border_b(1).border_color(t.border)
        .child(h_flex().gap(8).items_center()
          .child(div().font_semibold().child("Inbox"))
          .child(div().text_size(11).text_color(t.dim).child(`${all.length} open`))
          .when(nSnoozed > 0, (el) => el.child(div().id("inbox-wake").ml_auto().text_size(11).text_color(t.dim).hover((s) => s.text_color(t.foreground))
            .tooltip("Show snoozed items again").on_click(() => setShared("inbox.snoozed", {})).child(`${nSnoozed} snoozed · Wake`))))
        .child(h_flex().gap(4).flex_wrap().children(FILTERS.filter((f) => f.id !== "slack" || slackOn).map(chip))))
      // Slack not connected: say how to connect it, or turn the sweep off, instead of a red error.
      .when(slackOn && Boolean(slack.notConnected) && (filter === "all" || filter === "slack"), (el) => el.child(v_flex().flex_none().px(14).py(10).gap(6)
        .border_b(1).border_color(t.border).bg(t.raised)
        .child(div().text_size(12.5).font_medium().child("Connect Slack to see asks for you"))
        .child(div().text_size(11.5).text_color(t.muted).child("The sweep reads Slack through MCPLocker's slackv2/messaging service. Connect it there (pi: /mcplocker; yukon: yukon mcp auth mcplocker), then check again."))
        .child(h_flex().gap(6).pt(2)
          .child(button({ label: slack.running ? "Checking…" : "Check again", primary: true, run: () => !slack.running && setShared("inbox.slack.request", Date.now()) }, "sl-connect"))
          .child(button({ label: "I don't use Slack", run: () => settings({ slack: { enabled: false } }) }, "sl-off")))))
      .when(slackOn && !slack.notConnected && (filter === "all" || filter === "slack"), (el) => el.child(h_flex().flex_none().px(14).py(6).gap(8).items_center().text_size(11.5)
        .border_b(1).border_color(t.border).bg(slack.error ? t.raised : t.background).text_color(slack.error ? t.blocked : t.dim)
        .child(div().size(7).rounded(4).flex_none().bg(slack.error ? t.blocked : slack.running ? t.working : t.done))
        .child(div().flex_1().min_w(0).truncate().child(sweep))
        .when(!slack.running, (el) => el.child(button({ label: "Check now", run: () => setShared("inbox.slack.request", Date.now()) }, "sl-check")))))
      .child(v_flex().id("inbox-list").flex_1().min_h(0).overflow_y_scrollbar()
        .children(body)
        .when(body.length === 0, (el) => el.child(v_flex().p(24).gap(4).items_center()
          .child(div().text_color(t.muted).child(filter === "slack" ? "No Slack asks waiting on you" : "Nothing needs you"))
          .child(div().text_size(11.5).text_color(t.dim).child(`Agents update live; GitHub every ${ghEvery} minutes${slackOn ? `; Slack every ${every}` : ""}`)))))
      .when(!slackOn, (el) => el.child(h_flex().id("inbox-slack-off").flex_none().px(14).py(9).gap(8).items_center().border_t(1).border_color(t.border).bg(t.chrome)
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.dim).child(`Slack sweep is off · ${harness}`))
        .child(button({ label: "Enable", run: () => settings({ slack: { enabled: true } }) }, "sl-enable"))));
  }
}
