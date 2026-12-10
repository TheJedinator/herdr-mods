import { focused, layout, panes, run, shared, spaces, setShared } from "herdr";
import { cloneFor } from "./clones.js";

const tabName = (host, repo, n) => `${host.toLowerCase() === "github.com" ? "" : host + "/"}${repo}#${n}`;

export function registerTab(r, pane) {
  const own = pane && panes().find(p => p.pane === pane);
  const tab = own?.tab ?? spaces().find(s => s.active)?.tabs.find(t => t.active && t.name === tabName(r.host, r.repo, r.number))?.id;
  if (tab) setShared(`review.tab:${r.url.toLowerCase()}`, tab);
}

// A zero-width keys block receives these commands even when the queue is closed.
export function openCommand(url, view = "resume") {
  return `review.open-${view}:${encodeURIComponent(url)}`;
}

export async function openRequest(command) {
  const match = /^open-(resume|files|threads|unresolved|overview):(.+)$/.exec(command);
  if (!match) return;
  const url = decodeURIComponent(match[2]);
  const pr = /^https:\/\/([\w.-]+)\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(url);
  if (!pr) throw new Error("Not a pull request URL.");
  const [, host, repo, n] = pr, number = Number(n), view = match[1];
  const canonical = `https://${host}/${repo}/pull/${n}`, key = canonical.toLowerCase();
  const source = focused(), all = spaces().flatMap(s => s.tabs);
  const reviewPanes = panes().filter(p => p.mod === "review");
  const name = tabName(host, repo, n);
  const saved = shared(`review.tab:${key}`);
  const tab = all.find(t => reviewPanes.some(p => p.tab === t.id) && (t.id === saved || t.name.toLowerCase() === name.toLowerCase()));
  if (source?.tab && source.tab !== tab?.id) setShared(`review.origin:${key}`, source.tab);
  if (tab) {
    if (view !== "resume") setShared("review.show", { pr: key, view, at: Date.now() });
    run("tab.select", { id: tab.id });
    return;
  }
  const hint = shared("review.openHint");
  const row = hint?.url?.toLowerCase() === key ? hint : {};
  const c = await cloneFor(repo, host);
  run("tab.new", { name, mod: "review", ...(source?.space ? { space: source.space } : {}), props: { review: {
    ...row, host, repo, number, title: row.title || name, url: canonical, clone: c?.main ?? null, on: c?.on ?? null, view,
  } } });
}

export function backToQueue(r) {
  const tab = shared(`review.origin:${r.url.toLowerCase()}`);
  if (tab && spaces().some(s => s.tabs.some(t => t.id === tab))) run("tab.select", { id: tab });
  const find = n => n?.content?.mod === "review" && !n.content.props?.keys ? n.id : n?.children?.map(find).find(Boolean);
  const child = find(layout());
  if (child) {
    run("layout.select", { stack: "panel-body", child });
    run("layout.show", { id: "panel" });
  }
}
