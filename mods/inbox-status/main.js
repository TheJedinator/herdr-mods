// Inbox fetcher: the layout's only reader for the Inbox. It polls GitHub for the local branches'
// PR checks and your review requests, reads blocked agents' screens, and runs the optional Slack
// sweep through a configurable harness (Yukon or Pi). Other mods read shared "inbox.*" state.
// Adapted from digitaltracer/herdr-plugins cc-status (MIT), trimmed to the Inbox and harness-neutral.

import * as fs from "fs/promises";
import { View, div } from "gpui-kit";
import { agents, spaces, panes, exec, hc, shared, setShared, notify, nextCommand, appHome } from "herdr";
import { invocation, parseOutput } from "./llm.js";
import { SLACK_TIMEOUT, slackPrompt, loadState, saveState, merge, apply, publish } from "./slack.js";
import { DEFAULT_BRANCHES, ciState, snippet } from "./github.js";
import { withDefaults, patch, loadSettings, saveSettings, inHours } from "./settings.js";

const REVIEWS_EVERY = 5 * 60_000;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export default class InboxStatus extends View {
  init(_props, cx) {
    this.roots = {};
    this.busy = false;
    this.lastRun = 0;
    this.reviewsAt = 0;
    this.error = null;
    this.reading = new Set();
    this.settings = withDefaults({});
    this.settingsPath = `${appHome()}/inbox.json`;
    this.slackPath = `${appHome()}/data/inbox/slack.json`;
    this.slackBusy = false;
    this.slackQueue = Promise.resolve();
    this.handled = {
      settings: shared("inbox.settings.update")?.at ?? 0,
      slackRequest: shared("inbox.slack.request") ?? 0,
      slackAction: shared("inbox.slack.action")?.at ?? 0,
      githubRequest: shared("inbox.github.request") ?? 0,
    };
    // Settings first, then what the last sweep saved (dropping a "running" left by a build replaced mid-sweep).
    cx.spawn(async (cx) => {
      await this.readSettings(true);
      await this.slackChange(() => ({ running: false }));
      this.tick(cx);
    });
    cx.timer.every(60_000, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "refresh") this.refresh(cx, true);
        if (c === "slack") this.slack(cx, true);
        cx.notify();
      }
    });
  }

  // The settings file, read again each minute so hand edits apply; call from inside a task.
  async readSettings(write = false) {
    const { settings, error, missing } = await loadSettings(this.settingsPath);
    this.settingsError = error;
    if (missing && write) {
      try { await saveSettings(this.settingsPath, settings); } catch (e) { this.settingsError = String(e?.message ?? e); }
    }
    if (!same(settings, this.settings) || !shared("inbox.settings")) { this.settings = settings; this.publishSettings(); }
  }

  publishSettings() {
    const next = { ...this.settings, file: this.settingsPath, fileError: this.settingsError ?? null };
    if (!same(next, shared("inbox.settings"))) setShared("inbox.settings", next);
  }

  tick(cx) {
    const st = this.settings, now = Date.now(), hour = new Date().getHours();
    cx.spawn(async () => { await this.readSettings(); });
    this.syncRequests(cx);
    if (st.github.enabled && now - this.lastRun >= st.github.everyMin * 60_000) this.refresh(cx, false);
    // While Slack isn't connected, scheduled runs wait; Check now asks again.
    const sl = shared("inbox.slack") ?? {};
    if (st.slack.enabled && !sl.notConnected && inHours(hour, st.slack.hours)
      && now - Math.max(sl.lastAt ?? 0, sl.failedAt ?? 0, this.slackStarted ?? 0) >= st.slack.everyMin * 60_000) this.slack(cx);
    cx.notify();
  }

  syncRequests(cx) {
    const up = shared("inbox.settings.update");
    if (up?.at > this.handled.settings) {
      this.handled.settings = up.at;
      const next = patch(this.settings, up.patch);
      cx.spawn(async () => {
        try { await saveSettings(this.settingsPath, next); this.settings = next; this.settingsError = null; }
        catch (e) { this.settingsError = String(e?.message ?? e); }
        this.publishSettings();
        if (next.slack.enabled) this.slack(cx, true);
      });
    }
    const greq = shared("inbox.github.request") ?? 0;
    if (greq > this.handled.githubRequest) { this.handled.githubRequest = greq; this.refresh(cx, true); }
    const sreq = shared("inbox.slack.request") ?? 0, sact = shared("inbox.slack.action");
    if (sreq > this.handled.slackRequest) { this.handled.slackRequest = sreq; this.slack(cx, true); }
    if (sact?.at > this.handled.slackAction) {
      this.handled.slackAction = sact.at;
      cx.spawn(async () => { await this.slackChange((st) => { apply(st, sact, Date.now()); }); });
    }
  }

  async repoOf(cwd) {
    if (!(cwd in this.roots)) {
      const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd }).catch(() => null);
      this.roots[cwd] = r?.code === 0 ? r.stdout.trim() : null;
    }
    return this.roots[cwd];
  }

  // One PR lookup per (repo, branch) shown in a local space.
  async targets() {
    const all = panes(), out = new Map();
    for (const s of spaces()) {
      if (s.machine) continue;
      const tabIds = new Set(s.tabs.map((t) => t.id));
      for (const p of all) {
        if (!tabIds.has(p.tab) || !p.cwd || !p.branch || DEFAULT_BRANCHES.has(p.branch)) continue;
        const repo = await this.repoOf(p.cwd);
        const key = `${repo}|${p.branch}`;
        if (repo && !out.has(key)) out.set(key, { space: s.id, spaceName: s.name, repo, branch: p.branch });
      }
    }
    return [...out.values()];
  }

  refresh(cx, forceReviews) {
    if (this.busy) return;
    this.busy = true;
    this.lastRun = Date.now();
    cx.spawn(async (cx) => {
      try {
        const prev = shared("inbox.github") ?? {};
        const prs = [];
        for (const t of await this.targets()) {
          const r = await exec("gh", ["pr", "view", t.branch, "--json", "number,title,url,state,isDraft,reviewDecision,statusCheckRollup"], { cwd: t.repo, timeout: 20_000 }).catch(() => null);
          if (r?.code !== 0) continue;
          const pr = JSON.parse(r.stdout);
          if (pr.state !== "OPEN") continue;
          prs.push({ ...t, number: pr.number, title: pr.title, url: pr.url, draft: pr.isDraft, review: pr.reviewDecision, ...ciState(pr.statusCheckRollup) });
        }
        let reviews = prev.reviews ?? [];
        if (forceReviews || Date.now() - this.reviewsAt >= REVIEWS_EVERY) {
          // Direct requests by default: team requests (review-requested) can flood the list.
          const scope = this.settings.github.reviews === "all" ? "--review-requested=@me" : "user-review-requested:@me";
          const r = await exec("gh", ["search", "prs", scope, "--state=open", "--json", "number,title,url,repository,author", "--limit", "20"], { timeout: 20_000 });
          if (r.code !== 0) throw new Error(r.stderr.trim().split("\n")[0] || "gh search failed");
          reviews = JSON.parse(r.stdout).map((x) => ({ number: x.number, title: x.title, url: x.url, repo: x.repository?.nameWithOwner ?? "", author: x.author?.login ?? "" }));
          this.reviewsAt = Date.now();
        }
        const next = { prs, reviews };
        if (!same(next, { prs: prev.prs, reviews: prev.reviews })) setShared("inbox.github", next);
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e).slice(0, 120);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  // Reads a blocked agent's screen once per blocked spell; drops agents that moved on.
  syncSnippets(cx) {
    const blocked = new Set(agents().filter((a) => a.status === "blocked").map((a) => a.address));
    const stored = shared("inbox.snippets") ?? {};
    const kept = Object.fromEntries(Object.entries(stored).filter(([k]) => blocked.has(k)));
    if (!same(kept, stored)) setShared("inbox.snippets", kept);
    for (const address of blocked) {
      if (address in kept || this.reading.has(address)) continue;
      this.reading.add(address);
      cx.spawn(async () => {
        const r = await hc(["read", address, "--lines", "0"]).catch(() => null);
        this.reading.delete(address);
        if (r?.code === 0) setShared("inbox.snippets", { ...(shared("inbox.snippets") ?? {}), [address]: snippet(r.stdout) });
      });
    }
  }

  // Reads, changes and writes the Slack state one at a time, so a tick never races a sweep.
  // Awaited from inside a cx.spawn task: Herdr calls like setShared need one.
  async slackChange(change) {
    const before = this.slackQueue;
    let release;
    this.slackQueue = new Promise((r) => { release = r; });
    await before;
    try {
      const state = await loadState(this.slackPath);
      const status = change(state) ?? {};
      await saveState(this.slackPath, state);
      setShared("inbox.slack", publish(state, { ...(shared("inbox.slack") ?? {}), ...status }));
    } catch (e) {
      console.log("inbox-status slack:", e);
    } finally {
      release();
    }
  }

  // Herdr's exec does not read the shell's PATH, so run the harness through an interactive login
  // shell: mise's shims (and the node they need) come from the user's zsh profile. The prompt goes
  // in on stdin: Yukon's CLI is killed by SIGKILL when the prompt is a long argv entry.
  async ask(prompt, timeout) {
    const dir = `${appHome()}/data/inbox`;
    await fs.mkdir(dir, { recursive: true });
    const promptPath = `${dir}/prompt.txt`;
    await fs.writeFile(promptPath, prompt);
    const cfg = this.settings.llm;
    const { bin, args } = invocation(cfg);
    const r = await exec("/bin/zsh", ["-lic", 'p="$1"; shift; exec "$@" < "$p"', "sh", promptPath, bin, ...args], { cwd: dir, timeout });
    if (r.code !== 0) throw new Error(String(r.stderr || r.stdout || `${bin} exited ${r.code}`).trim().split("\n")[0].slice(0, 160));
    return parseOutput(cfg.harness, r.stdout);
  }

  slack(cx, forced = false) {
    if (this.slackBusy) return;
    this.slackBusy = true;
    this.slackStarted = Date.now();
    cx.spawn(async (cx) => {
      const started = Date.now();
      setShared("inbox.slack", { ...(shared("inbox.slack") ?? {}), running: true });
      try {
        const state = await loadState(this.slackPath);
        const s = await this.ask(slackPrompt(state, started), SLACK_TIMEOUT);
        if (s?.connected === false) {
          await this.slackChange(() => ({ running: false, notConnected: true, error: null, failedAt: started }));
          return;
        }
        if (!Array.isArray(s?.items)) throw new Error(s?.error || "sweep returned no items list");
        if (s.error) throw new Error(s.error);
        let fresh = [];
        await this.slackChange((st) => {
          fresh = merge(st, s, started);
          st.runs = [...st.runs, { at: started, ok: true, items: s.items.length }].slice(-50);
          return { running: false, error: null, failedAt: null, notConnected: false };
        });
        for (const it of fresh.slice(0, 3)) notify({ title: `${it.from} in ${it.channel}`, body: it.text, level: "warning", timeout: 15_000 });
      } catch (e) {
        const error = String(e?.message ?? e).slice(0, 160);
        await this.slackChange((st) => { st.runs = [...st.runs, { at: started, ok: false, error }].slice(-50); return { running: false, error, failedAt: Date.now() }; });
      } finally {
        this.slackBusy = false;
        cx.notify();
      }
    });
  }

  render(cx) {
    this.syncSnippets(cx);
    this.syncRequests(cx);
    return div();
  }
}
