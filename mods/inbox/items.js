// The Inbox's item list, built from live agents and shared state. Pure data, so the tests can read it.
// Adapted from digitaltracer/herdr-plugins cc-inbox (MIT).

const CLOSED = { you: "done", sweep: "you replied", skipped: "skipped" };
export const SECTIONS = ["NEEDS YOU NOW", "REVIEW", "NEW FOR YOU"];

export const finish = (a) => a.since ?? a.seq;
export const isDismissed = (dismissed, a) => dismissed?.[a.address] === finish(a);

export function agentItems(list, { snippets = {}, dismissed = {}, timeOf = () => null } = {}) {
  const out = [];
  for (const a of list ?? []) {
    const time = timeOf(a.tab) ?? null;
    if (a.status === "blocked") {
      out.push({ key: `a-${a.address}`, group: "agents", section: 0, kind: "AGENT", tone: "blocked", time,
        title: `${a.space_name} · ${a.tab_name}`, body: snippets[a.address] || "Waiting for you", address: a.address });
    } else if (a.status === "done" && !isDismissed(dismissed, a)) {
      out.push({ key: `a-${a.address}`, group: "agents", section: 1, kind: "DONE", tone: "done", time,
        title: `${a.space_name} · ${a.tab_name} finished`, body: a.title || a.program?.name || "", address: a.address, dismissible: true });
    }
  }
  return out;
}

export function githubItems(gh) {
  const out = [];
  for (const p of gh?.prs ?? []) {
    if (p.ci !== "fail") continue;
    out.push({ key: `ci-${p.url}`, group: "github", section: 1, kind: "CI", tone: "blocked",
      title: `#${p.number} failed: ${(p.failed ?? []).map((f) => f.name).slice(0, 2).join(", ")}`,
      body: `${p.spaceName} · ${p.title}`, url: p.url });
  }
  for (const r of gh?.reviews ?? []) {
    out.push({ key: `rv-${r.url}`, group: "github", section: 1, kind: "PR", tone: "accent",
      title: `Review requested: #${r.number}`, body: `${r.repo} · ${r.title}${r.author ? ` · ${r.author}` : ""}`, url: r.url });
  }
  return out;
}

export function slackItems(slack) {
  return (slack?.items ?? []).map((s) => {
    const ask = s.kind === "ask";
    return {
      key: `sl-${s.permalink}`, group: "slack", section: s.urgent || s.due ? 0 : 2,
      kind: ask ? "SLACK" : "FYI", ask, tone: ask ? "working" : "muted", time: s.at, ticked: s.ticked,
      title: `${s.from} in ${s.channel}${s.due ? ` · due ${s.due}` : ""}${s.ticked ? ` · ${ask ? CLOSED[s.by] ?? "done" : "seen"}` : ""}`,
      body: s.text, permalink: s.permalink,
    };
  });
}

// The items shown in the All / Agents / GitHub views: open Slack asks, never FYIs or closed ones.
export function inboxItems({ agents: list, snippets, dismissed, timeOf, github, slack, slackEnabled }) {
  return [
    ...agentItems(list, { snippets, dismissed, timeOf }),
    ...(slackEnabled ? slackItems(slack).filter((s) => s.ask && !s.ticked) : []),
    ...githubItems(github),
  ];
}

export function counts(items) {
  const out = { all: items.length, agents: 0, slack: 0, github: 0 };
  for (const i of items) out[i.group] += 1;
  return out;
}

// What the item says now. A snooze ends early when this changes (another check fails, the ask closes).
export function signature(i) {
  if (i.group === "github") return `${i.kind}:${i.title}:${i.url}`;
  if (i.group === "slack") return `${i.ticked ? "closed" : "open"}:${i.title}:${i.permalink}`;
  return `${i.kind}:${i.title}:${i.body}`;
}

export function isSnoozed(i, snoozed, now) {
  const s = snoozed?.[i.key];
  return Boolean(s && s.until > now && s.sig === signature(i));
}

export function visibleItems(items, snoozed, now) {
  return items.filter((i) => !isSnoozed(i, snoozed, now));
}
