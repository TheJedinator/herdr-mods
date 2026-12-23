import { div, View } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, TextView, Scrollbar, ScrollHandle, v_virtual_list, VirtualListScrollHandle, Popover, Popup } from "gpui-base";
import { exec, agents, focused, theme, settings, props, hc, shared, setShared, run, layout } from "herdr";
import { READ, git, diffRows, numstat, msg, ago, fetchPull, hasCommit, pullRef } from "./lib.js";
import * as host from "./hosting.js";
import { prState, mergePR, updateBranch, setDraft, deleteBranch, setAutoMerge } from "./mine.js";
import { repairOrPick } from "./agents.js";
import { checkout, localBranch, openDiffr, openSpace, spaceAt, worktreeOf } from "./checkout.js";
import { tokenize, languageOf } from "./highlight.js";
import { palette } from "./palette.js";
import { PALETTE } from "./config.js";
import { fileTree, reviewCommits } from "./navigation.js";
import { scratchTree, guidePaths, startGuide, readGuide } from "./guide.js";
import { viewName, overview as overviewView, conversation as threadsView, openThreads as enterThreads, applyThreads as threadsLoaded } from "./threads.js";
import { backToQueue } from "./open.js";
import { rawIds, apiIds, reviewed as isReviewed, nextUnreviewed } from "./progress.js";
import { newId, cantFinish } from "./drafts.js";

const ROW = 20;
// Below this width the identity row drops its secondary details and the guide takes the body
// instead of a column squeezing the diff and the file list.
const WIDE = 960;
// The inline editor's own heights, stated so the virtual list can size the slot it takes.
const EDITOR_BAR = 26, EDITOR_BOX = 72, EDITOR_ACT = 30, EDITOR_MSGS = 94;
const threadHeight = th => Math.min(240, 40 + th.notes.length * 48);
// A diff line's keys for matching comments: removed lines live on the old side, the rest on the new.
const keysOf = (x) => (x.kind === "-" ? [`old:${x.old}`] : x.kind === "+" ? [`new:${x.new}`] : [`new:${x.new}`, `old:${x.old}`]);
const anchorKey = (a) => (a.kind === "-" ? `old:${a.old}` : `new:${a.new}`);
const stopKey = (s) => `${s.side === "old" ? "old" : "new"}:${s.line}`;
const CHECK_LOOK = { success: ["✓", "ansi2"], failed: ["✗", "ansi1"], running: ["●", "working"], pending: ["○", "dim"], skipped: ["–", "dim"] };
const SEVERITY = (t) => ({ blocker: t.ansi1, major: t.blocked, minor: t.muted, nit: t.dim });

// Tokens for a file's rows, carrying an open block comment or string from line to line.
// A hunk header starts fresh: the lines between hunks aren't shown.
function colour(rows, path) {
  const lang = languageOf(path);
  let state = null;
  for (const x of rows) {
    if (x.kind === "@") { state = null; continue; }
    x.text = x.text.replace(/\t/g, "    ");
    if (!lang) { x.spans = [{ text: x.text, cls: "" }]; continue; }
    const r = tokenize(x.text, lang, state);
    x.spans = r.spans; state = r.state;
  }
  return rows;
}

// A pull request's review tab. The code is the PR's head and base fetched into hidden refs in
// the space's clone (nothing checked out), or, without a clone, GitHub's patches.
// Files on the left, the diff on the right; select a line (shift-click for a range) to comment
// or ask Claude. The bar on top runs the review: Start review collects pending comments,
// Submit posts them at once with Comment, Approve or Request changes.
export class Review {
  constructor(view, cx) {
    this.view = view;
    const review = this;
    // Lazy rows cannot own handlers. A retained view owns the editor and its text focus.
    this.inlineEditor = cx.new(class extends View {
      render() { return review.sel ? review.composer(theme()) : div(); }
    });
    this.refreshEditor = () => { cx.notify(this.inlineEditor); cx.notify(); };
    this.r = props().review;
    this.files = []; this.rows = []; this.open = null; this.sel = null;
    this.threads = []; this.drafts = []; this.reviewing = false;
    this.event = "COMMENT";
    this.view_ = viewName(this.r.view); this.threadFilter = "all";
    this.expandedId = null; this.replyToId = null; this.menuId = null;
    this.fresh = null; this.order = null; this.baseline = null; this.pendingExpand = false;
    if (this.r.view === "unresolved") enterThreads(this, true);
    this.folds = new Map(); this.parsed = new Map(); // comment disclosures: open state, parsed bodies
    this.shown = shared("review.show")?.at; // a request from before this tab opened is not for it
    this.full = false;          // whole file instead of hunks
    this.fileMode = shared("review.fileMode") === "tree" ? "tree" : "list";
    this.collapsed = new Set();
    this.commits = []; this.commit = null; this.scopeSequence = 0;
    this.guide = { state: "none" }; this.showGuide = false; this.guideScroll = ScrollHandle.new();
    this.diffScroll = VirtualListScrollHandle.new();
    this.ids = new Map(); // path -> the content id a reviewed mark holds at
    // this.editing is a pending comment's id, never its object: a poll replaces the objects.
    this.replyTo = null; this.editing = null; this.fromStop = null;
    this.box = TextareaState.new({ placeholder: "Comment, or a question for Claude…", rows: 3 });
    this.summary = TextareaState.new({ placeholder: "Review summary (optional)", rows: 3 });
    // The menu reads the summary each frame (Submit's enablement, the hint): redraw as it changes.
    this.summary.on("change", (_e, cx) => cx.notify());
    this.convReply = TextareaState.new({ placeholder: "Reply…", rows: 3 });
    this.convComment = TextareaState.new({ placeholder: "Comment on the pull request…", rows: 3 });
    // The last detail drawn at once; loadRequest replaces it. Posting waits for fresh refs.
    try { this.cached = JSON.parse(localStorage.getItem(this.detailKey) ?? "null"); } catch { this.cached = null; }
    if (this.cached) threadsLoaded(this, this.cached.detail, cx);
    this.loadCode(cx);
    this.loadRequest(cx, true);
    // A push by the author shows Update; checks and a running guide refresh themselves.
    cx.timer.every(60000, (cx) => this.pollRequest(cx));
    cx.timer.every(5000, (cx) => { if (this.guide.state === "running") this.pollGuide(cx); });
  }

  get repo() { return { host: this.r.host, repo: this.r.repo, on: this.r.on }; }
  get storageId() { return `${this.r.host === "github.com" ? "" : this.r.host + "/"}${this.r.repo}#${this.r.number}`; }
  get draftKey() { return `review.drafts.${this.storageId}`; }
  get stopsKey() { return `review.guide.${this.storageId}.${(this.head ?? "").slice(0, 12)}`; }
  // shortcut: one entry per PR ever opened, never pruned; prune by age if localStorage grows.
  get detailKey() { return `review.detail:${this.storageId}`; }
  git(args) { return git(this.r.clone, [...READ, ...args], this.r.on); }

  // ---- loading ----

  // The PR's code: fetched refs in the clone, else GitHub's patches (api mode).
  loadCode(cx) {
    if (this.loading) return;
    this.loading = true; this.error = null;
    cx.spawn(async (cx) => {
      try {
        // First load: refs the panel prefetched at the listed head need no network.
        const quick = this.codeRefs ? null : await this.prefetched().catch(() => null);
        const refs = quick ?? await host.refs(this.repo, this.r.number);
        this.api = !this.r.clone;
        if (this.r.clone) {
          try {
            const got = quick ?? await fetchPull(this.r.clone, this.r.on, this.r.number, refs.baseRef);
            // GitHub diffs against the merge base with the base commit it recorded; the fetched
            // base tip stands in when that commit isn't here.
            const start = (await hasCommit(this.r.clone, this.r.on, refs.start)) ? refs.start : got.base;
            const base = (await this.git(["merge-base", start, got.head])).out;
            if (!base) throw new Error(`No common history with ${refs.baseRef}`);
            this.head = got.head; this.base = base;
            this.commits = await reviewCommits((args) => this.git(args), base, got.head);
            if (this.commit && !this.commits.some((c) => c.sha === this.commit)) this.commit = null;
          } catch (e) {
            this.api = true;
            this.note = `Showing GitHub's patches: ${msg(e)}`;
          }
        }
        if (this.api) { this.head = refs.head; this.base = refs.base; this.commits = []; this.commit = null; }
        this.codeRefs = refs;
        await this.showCommit(this.commit);
        this.pollGuide(cx);
      } catch (e) { this.error = msg(e); }
      finally { this.loading = false; cx.notify(); }
    });
  }

  // The listed head and base, when the hidden head ref already holds them. -> refs | null
  async prefetched() {
    const { clone, on, number, head, baseSha, target } = this.r;
    if (!clone || !head || !baseSha) return null;
    const have = await this.git(["rev-parse", "--verify", "--quiet", pullRef(number, "head")]);
    if (have.out !== head || !(await hasCommit(clone, on, baseSha))) return null;
    return { head, base: baseSha, start: baseSha, baseRef: target };
  }

  // The thread views (threads.js): the header enters one by name.
  openThreads(unresolved, cx) { enterThreads(this, unresolved, cx); }
  applyThreads(detail, cx, opts) { threadsLoaded(this, detail, cx, opts); }

  // The head/base being reviewed stay separate from the commit being browsed: the stale-comment
  // guard always compares what's shown with the PR's head on GitHub.
  async showCommit(sha) {
    const commit = this.commits.find((c) => c.sha === sha);
    const base = commit?.parent || this.base, head = commit?.sha || this.head;
    if (!base || !head) return false;
    const sequence = ++this.scopeSequence;
    this.commit = commit?.sha ?? null;
    this.scopeLoading = true; this.sel = null; this.rows = []; this.files = [];
    this.replyTo = null; this.editing = null; this.fromStop = null;
    try {
      if (this.api) {
        const list = await host.files(this.repo, this.r.number);
        if (sequence !== this.scopeSequence) return false;
        this.files = list;
      } else {
        const stat = await this.git(["diff", "--numstat", "-z", "-M", base, head, "--"]);
        if (sequence !== this.scopeSequence) return false;
        if (!stat.ok) throw new Error(stat.err);
        this.files = numstat(stat.out);
      }
      this.diffBase = base; this.diffHead = head;
      if (!this.files.some((f) => f.path === this.open)) this.open = this.files[0]?.path ?? null;
      // Reviewed marks belong to the pull request's diff; a single commit's view leaves them.
      if (!commit) await this.loadIds(base, head, sequence);
      if (sequence !== this.scopeSequence) return false;
      if (this.open) { this.expandPath(this.open); await this.load(this.open); }
      return sequence === this.scopeSequence;
    } finally {
      if (sequence === this.scopeSequence) this.scopeLoading = false;
    }
  }

  // The content id of every file in this diff, and the stored marks narrowed to the files
  // that are still here. A file whose content changed no longer matches, so its mark drops.
  async loadIds(base, head, sequence) {
    if (this.api) {
      this.ids = apiIds(this.files, base);
    } else {
      const r = await this.git(["diff", "--raw", "--no-abbrev", "-z", "-M", base, head, "--"]);
      if (sequence !== this.scopeSequence) return;
      if (!r.ok) { this.ids = new Map(); return; }
      this.ids = rawIds(r.out);
    }
    const marks = this.marksStored(), kept = {};
    for (const f of this.files) if (marks[f.path] && marks[f.path] === this.ids.get(f.path)) kept[f.path] = marks[f.path];
    if (Object.keys(kept).length !== Object.keys(marks).length) this.storeMarks(kept);
    this.marked = kept;
  }

  get marksKey() { return `review.marked.${this.r.url ?? `${this.r.host}/${this.r.repo}#${this.r.number}`}`; }
  marksStored() {
    try { return JSON.parse(localStorage.getItem(this.marksKey) ?? "{}") ?? {}; } catch { return {}; }
  }
  storeMarks(marks) {
    this.marked = marks;
    if (Object.keys(marks).length) localStorage.setItem(this.marksKey, JSON.stringify(marks));
    else localStorage.removeItem(this.marksKey);
  }
  reviewed(path) { return isReviewed(this.marked, path, this.ids.get(path)); }
  // Explicit: only the reviewer's own press marks a file, and only at the content shown.
  toggleReviewed(path, cx) {
    if (this.commit || !this.ids.get(path)) return;
    const marks = { ...this.marksStored() };
    if (this.reviewed(path)) delete marks[path]; else marks[path] = this.ids.get(path);
    this.storeMarks(marks); cx.notify();
  }
  // Marks this file, then moves to the next one still unmarked, wrapping once. The press
  // stays on screen as that file's row.
  markAndNext(path, cx) {
    if (this.commit || !this.ids.get(path)) return;
    this.storeMarks({ ...this.marksStored(), [path]: this.ids.get(path) });
    const next = nextUnreviewed(this.files, this.marked, this.ids, path);
    if (next) this.pick(next, cx); else cx.notify();
  }

  chooseCommit(sha, cx) {
    if (this.busy || this.loading || (sha && !this.commits.some((c) => c.sha === sha))) return;
    this.commitMenu = false;
    cx.spawn(async (cx) => {
      try { if (await this.showCommit(sha)) this.error = null; }
      catch (e) { this.error = msg(e); }
      cx.notify();
    });
    cx.notify();
  }

  expandPath(path) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) this.collapsed.delete(parts.slice(0, i).join("/"));
  }

  // The PR's head, comments, checks and merge state; pending comments come back from shared state.
  // On the first load the cached detail stands when the listed update time matches it.
  loadRequest(cx, first = false) {
    cx.spawn(async (cx) => {
      try {
        const current = first && this.r.updated && this.cached?.detail.updated === this.r.updated;
        const [refs, d, st] = await Promise.all([
          host.refs(this.repo, this.r.number), current ? this.cached.detail : host.detail(this.repo, this.r.number),
          prState(this.repo, this.r.number).catch(() => null),
        ]);
        this.refs = refs; this.pr = st;
        this.findLocal(cx);
        threadsLoaded(this, d, cx);
        if (!current) localStorage.setItem(this.detailKey, JSON.stringify({ detail: d }));
        this.drafts = shared(this.draftKey) ?? [];
        if (this.drafts.length) this.reviewing = true;
        this.requestError = null;
      } catch (e) { this.requestError = msg(e); }
      cx.notify();
    });
  }

  // Every minute: new pushes (Update appears), checks, merge state, and new activity. Threads
  // cost a fetch only when GitHub's updatedAt moved, and threads.js queues a reader's fresh
  // activity instead of moving the list.
  pollRequest(cx) {
    cx.spawn(async (cx) => {
      try {
        const [refs, st] = await Promise.all([host.refs(this.repo, this.r.number), prState(this.repo, this.r.number).catch(() => null)]);
        if (JSON.stringify(st) !== JSON.stringify(this.pr)) { this.pr = st; cx.notify(); }
        if (this.refs && refs.head !== this.refs.head) { this.loadRequest(cx); return; }
        if (!this.detail || !refs.updated || refs.updated === this.detail.updated) return;
        const d = await host.detail(this.repo, this.r.number);
        this.requestError = null;
        threadsLoaded(this, d, cx, { poll: true });
        localStorage.setItem(this.detailKey, JSON.stringify({ detail: d }));
      } catch { /* offline: try again next minute */ }
    });
  }

  file(path) { return this.files.find((f) => f.path === path) ?? null; }

  async load(path) {
    const f = this.file(path), sequence = this.scopeSequence;
    this.commentable = null;
    if (this.api) {
      const rows = f?.patch ? diffRows(f.patch) : [];
      this.rows = rows.length ? colour(rows.slice(0, 5000), path) : [{ kind: "@", text: f?.binary ? "Binary file: no text diff" : "GitHub has no patch for this file (too large?)" }];
    } else {
      // Three lines of context, as GitHub shows: a comment can only go on a line it shows.
      const paths = f?.oldPath ? [f.oldPath, path] : [path];
      const diff = (u) => this.git(["diff", "--no-ext-diff", "--no-color", "-M", `-U${u}`, this.diffBase, this.diffHead, "--", ...paths]);
      const r = await diff(this.full ? 1000000 : 3);
      if (this.open !== path || sequence !== this.scopeSequence) return;
      const rows = r.ok ? diffRows(r.out) : [];
      const context = this.full && r.ok ? await diff(3) : null;
      if (this.open !== path || sequence !== this.scopeSequence) return;
      if (context) this.commentable = new Set(diffRows(context.out).flatMap((x) => (x.kind === "@" ? [] : keysOf(x))));
      this.rows = rows.length ? colour(rows.slice(0, 5000), path) : [{ kind: "@", text: r.ok ? "No text diff (binary or mode change)" : r.err }];
    }
    this.width = Math.max(300, ...this.rows.map((x) => Math.min(x.text.length, 400) * 7 + 110));
    this.sel = null;
  }

  pick(path, cx) {
    if (this.showFileList) { this.showFileList = false; cx.notify(); }
    if (this.open === path) return;
    this.open = path; this.rows = []; this.sel = null; cx.notify();
    cx.spawn(async (cx) => { try { await this.load(path); } catch (e) { this.error = msg(e); } cx.notify(); });
  }

  // Comments, pending comments and guide stops on this file, by line key.
  marks() {
    const m = new Map();
    if (this.commit || this.scopeLoading) return m;
    const add = (k, what) => { const v = m.get(k) ?? { threads: 0, drafts: 0, stops: 0 }; v[what]++; m.set(k, v); };
    for (const t of this.threads) if (t.path === this.open && t.line != null && !t.outdated) add(`${t.side}:${t.line}`, "threads");
    for (const d of this.drafts) if (d.anchor.path === this.open) add(anchorKey(d.anchor), "drafts");
    for (const s of this.guide.guide?.stops ?? []) if (s.path === this.open && s.line) add(stopKey(s), "stops");
    return m;
  }

  // ---- the review guide ----

  stopState(s) { return (shared(this.stopsKey) ?? {})[s.id] ?? null; } // "accepted" | "dropped" | "seen" | null
  setStopState(s, state) { setShared(this.stopsKey, { ...(shared(this.stopsKey) ?? {}), [s.id]: state }); }

  pollGuide(cx) {
    if (this.api || !this.head) return;
    cx.spawn(async (cx) => {
      try {
        this.guidePaths ??= {};
        const paths = this.guidePaths[this.head] ??= await guidePaths(this.r.clone, this.r.on, this.r.number, this.head);
        const g = await readGuide(paths, this.r.on);
        const was = this.guide.state;
        this.guide = g;
        if (g.state === "ready" && was === "running") this.showGuide = true;
        if (g.state !== was || g.state === "running") cx.notify();
      } catch (e) { this.guide = { state: "failed", error: msg(e) }; cx.notify(); }
    });
  }

  runGuide(cx) {
    if (this.api) { this.note = "The guide needs the PR fetched into a clone of this repo."; cx.notify(); return; }
    this.act("Write guide", async () => {
      const paths = await guidePaths(this.r.clone, this.r.on, this.r.number, this.head);
      const tree = await scratchTree(this.r.clone, this.r.on, this.r.repo, this.r.number, this.head);
      await startGuide(paths, tree, this.r.on, {
        number: this.r.number, repo: this.r.repo, title: this.r.title, author: this.detail?.author ?? this.r.author ?? "",
        description: this.detail?.description ?? "", base: this.base, head: this.head,
      });
      this.guide = { state: "running", since: Date.now() };
      this.showGuide = true;
    }, cx);
  }

  // The diff line a stop points at (it must be in the PR's hunks), as an anchor.
  async anchorFor(s) {
    const file = this.file(s.path);
    if (!file) return null;
    const paths = file.oldPath ? [file.oldPath, s.path] : [s.path];
    const r = await this.git(["diff", "--no-ext-diff", "--no-color", "-M", "-U3", this.base, this.head, "--", ...paths]);
    const row = diffRows(r.out).find((x) => (s.side === "old" ? x.kind !== "+" && x.old === s.line : x.kind !== "-" && x.new === s.line));
    if (!row || row.kind === "@") return null;
    return { path: s.path, ...(file.oldPath ? { oldPath: file.oldPath } : {}), kind: row.kind, old: row.old ?? null, new: row.new ?? null };
  }

  acceptStop(s, cx) {
    if (this.blocked()) { this.note = this.blocked(); cx.notify(); return; }
    this.act("Accept suggestion", async () => {
      if (this.commit && !(await this.showCommit(null))) throw new Error("The diff changed: try again.");
      const a = await this.anchorFor(s);
      if (!a) throw new Error(`${s.path}:${s.line} isn't a line of the diff: Open it and pick the line.`);
      this.drafts = [...this.drafts, { id: newId(), local: true, body: s.comment, anchor: a, head: this.refs.head }];
      this.reviewing = true; this.saveLocal(); this.setStopState(s, "accepted");
    }, cx);
  }

  // Jumps to a stop's line; with `fill`, its suggested comment goes in the box to edit first.
  goTo(s, fill, cx, draft = null) {
    cx.spawn(async (cx) => {
      try {
        if (this.commit && !(await this.showCommit(null))) return;
        if (this.scopeLoading) return;
        const sequence = this.scopeSequence;
        this.view_ = "files";
        this.showFileList = false;
        // Narrow, the guide owns the body: a stop's jump goes back to the code.
        if (this.compact()) this.showGuide = false;
        this.expandPath(s.path);
        if (this.open !== s.path) { this.open = s.path; this.rows = []; this.sel = null; await this.load(s.path); }
        if (this.commit || sequence !== this.scopeSequence) return;
        const i = this.rows.findIndex((x) => (s.side === "old" ? x.kind !== "+" && x.old === s.line : x.kind !== "-" && x.new === s.line));
        if (i >= 0) {
          this.sel = { from: i, to: i }; this.editing = null;
          this.diffScroll.scroll_to_item(i, "center");
          if (draft) { this.editing = draft.id; this.replyTo = null; this.box.set_value(draft.body); this.box.focus(); }
          if (fill && s.comment) { this.box.set_value(s.comment); this.fromStop = s; this.box.focus(); }
          this.refreshEditor();
        } else this.note = `${s.path}:${s.line} isn't in this diff.`;
        if (s.id && !fill && this.stopState(s) === null) this.setStopState(s, "seen");
      } catch (e) { this.note = msg(e); }
      cx.notify();
    });
  }

  // ---- selection ----

  select(i, shift, cx) {
    if (this.rows[i]?.kind !== "+" && this.rows[i]?.kind !== "-" && this.rows[i]?.kind !== " ") return;
    // Unsaved text in an open draft editor stays until it is saved or cancelled.
    if (this.editing && this.sel && i !== this.sel.to) { cx.notify(); return; }
    let sel = shift && this.sel ? { from: Math.min(this.sel.from, i), to: Math.max(this.sel.to, i) } : { from: i, to: i };
    // A range can't cross a hunk header: GitHub only takes lines of one hunk.
    if (this.rows.slice(sel.from, sel.to + 1).some((x) => x.kind === "@")) sel = { from: i, to: i };
    this.sel = sel;
    this.confirm = null; this.replyTo = null; this.fromStop = null;
    // The editor is the item after the selected row, so this row keeps its index.
    this.diffScroll.scroll_to_item(sel.to, "center");
    this.box.focus();
    this.refreshEditor();
  }

  anchor() {
    if (!this.sel) return null;
    const last = this.rows[this.sel.to], first = this.rows[this.sel.from];
    if (!last || !first || last.kind === "@") return null;
    const oldPath = this.file(this.open)?.oldPath;
    const a = { path: this.open, ...(oldPath ? { oldPath } : {}), kind: last.kind, old: last.old ?? null, new: last.new ?? null };
    if (this.sel.from !== this.sel.to) a.start = { kind: first.kind, old: first.old ?? null, new: first.new ?? null };
    return a;
  }

  where() {
    const { from, to } = this.sel;
    const nums = this.rows.slice(from, to + 1).map((x) => x.new ?? x.old).filter((n) => n != null);
    return `${this.open}:${nums[0]}${nums.length > 1 && nums[nums.length - 1] !== nums[0] ? `–${nums[nums.length - 1]}` : ""}`;
  }

  // Why a comment can't be posted now, or null.
  blocked() {
    if (!this.refs) return this.requestError ? `Couldn't load the pull request: ${this.requestError}` : "Loading the pull request…";
    if (this.head && this.refs.head && this.head !== this.refs.head) return "New commits were pushed: Update first.";
    return null;
  }

  // Why the selected line can't take a comment, or null.
  lineBlocked() {
    if (this.scopeLoading) return "Loading the diff…";
    if (this.commit) return "Switch to All commits to comment on the pull request's diff.";
    const b = this.blocked();
    if (b) return b;
    const a = this.anchor();
    if (a && this.commentable && !this.commentable.has(anchorKey(a))) return "GitHub only takes comments on lines within 3 of a change.";
    return null;
  }

  // ---- actions ----

  // Runs a GitHub write with a busy label. `after(cx)` runs on success and `failed(cx)` on
  // failure, both with this task's cx: the caller's cx is stale once an await has passed.
  act(label, fn, cx, after = () => {}, failed = () => {}) {
    if (this.busy) return;
    this.busy = label; this.note = null; cx.notify();
    cx.spawn(async (cx) => {
      let ok = false;
      try { const out = await fn(); ok = true; this.note = typeof out === "string" ? out : `${label}: done`; }
      catch (e) { this.note = `${label} failed: ${msg(e)}`; }
      // Kept apart from the write: a problem refreshing afterwards isn't a failed write.
      try { if (ok) after(cx); else failed(cx); } catch (e) { this.note = `${this.note} (refresh: ${msg(e)})`; }
      this.busy = null; cx.notify();
    });
  }

  saveLocal() { setShared(this.draftKey, this.drafts.length ? this.drafts : null); }

  single(cx) {
    const body = this.box.value().trim(), a = this.anchor();
    if (!body || !a || this.lineBlocked()) return;
    this.act("Comment", () => host.lineComment(this.repo, this.r.number, this.refs, a, body), cx, (cx) => {
      this.box.set_value(""); this.sel = null; this.loadRequest(cx);
      if (this.fromStop) { this.setStopState(this.fromStop, "accepted"); this.fromStop = null; }
    });
  }

  addToReview(cx) {
    const body = this.box.value().trim(), a = this.anchor();
    if (!body || !a || this.lineBlocked()) return;
    if (this.busy) return;
    this.drafts = [...this.drafts, { id: newId(), local: true, body, anchor: a, head: this.refs.head }];
    this.reviewing = true; this.saveLocal(); this.box.set_value(""); this.sel = null;
    if (this.fromStop) { this.setStopState(this.fromStop, "accepted"); this.fromStop = null; }
    cx.notify();
  }

  replyThread(th, box, cx) {
    const body = box.value().trim();
    if (!body || !th) return;
    this.act("Reply", () => host.reply(this.repo, this.r.number, th, body), cx, (cx) => {
      box.set_value(""); this.replyTo = null; this.replyToId = null; this.loadRequest(cx);
    });
  }

  resolveThread(th, cx) {
    this.act(th.resolved ? "Unresolve" : "Resolve", () => host.resolve(this.repo, this.r.number, th, !th.resolved), cx, (cx) => this.loadRequest(cx));
  }

  generalComment(cx) {
    const body = this.convComment.value().trim();
    if (!body) return;
    this.act("Comment", () => host.comment(this.repo, this.r.number, body), cx, (cx) => { this.convComment.set_value(""); this.loadRequest(cx); });
  }

  saveEdit(cx) {
    const body = this.box.value().trim();
    if (!body || !this.drafts.some(d => d.id === this.editing)) return;
    this.drafts = this.drafts.map(d => d.id === this.editing ? { ...d, body } : d); this.saveLocal();
    this.box.set_value(""); this.editing = null; cx.notify();
  }

  removeDraft(id, cx) {
    this.drafts = this.drafts.filter(d => d.id !== id); this.saveLocal(); cx.notify();
  }

  discard(cx) {
    this.drafts = []; this.saveLocal(); this.reviewing = false; this.confirm = null; cx.notify();
  }

  // Why the review can't be finished now, or null. The menu reads it fresh every frame.
  cantSubmit() {
    return cantFinish({
      blocked: this.blocked(), detail: this.detail, event: this.event, drafts: this.drafts,
      summary: this.summary.value(), refsHead: this.refs?.head ?? null,
    });
  }

  submit(cx) {
    const why = this.cantSubmit();
    if (why) { this.note = why; cx.notify(); return; }
    const body = this.summary.value().trim(), event = this.event, drafts = this.drafts;
    this.menu = false;
    this.act("Submit review", () => host.submitReview(this.repo, this.r.number, this.refs, drafts, body, event), cx, (cx) => {
      this.drafts = []; this.reviewing = false; this.saveLocal(); this.summary.set_value(""); this.loadRequest(cx);
    });
  }

  // Pulls the PR's latest commits into the hidden refs and reloads.
  update(cx) {
    this.sel = null;
    this.loadCode(cx); this.loadRequest(cx);
  }

  // ---- Claude ----

  // The agent in this PR's tab. Never a plain terminal: `hc send` presses Enter, and a shell
  // would run the pasted diff (backticks, $(...)) as commands.
  target() {
    this.tab ??= focused()?.tab ?? null;
    return agents().find((x) => x.tab === this.tab)?.address ?? null;
  }

  context() {
    const g = this.guide.guide;
    return `I'm reviewing GitHub pull request #${this.r.number} in ${this.r.repo}: "${this.r.title}" by ${this.detail?.author ?? this.r.author ?? "?"}. `
      + `This folder is a checkout of its head; the change is \`git diff ${this.base}...${this.head}\`. Don't modify anything.`
      + (g?.summary ? `\nA review guide summarised it as: ${g.summary}` : "");
  }

  // Sends to the agent in this tab, or opens Claude beside the diff with the PR as context.
  askClaude(text, cx, after = () => {}) {
    const to = this.target();
    this.act("Ask Claude", async () => {
      if (to) {
        const r = await hc(["send", to, text]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        return;
      }
      const folder = this.api ? (this.r.clone ?? undefined) : await scratchTree(this.r.clone, this.r.on, this.r.repo, this.r.number, this.head);
      run("terminal.open", { argv: ["claude", `${this.context()}\n\n${text}`], folder, place: "right", name: "Claude" });
    }, cx, after);
  }

  ask(cx) {
    if (!this.sel || this.busy) return;
    const body = this.rows.slice(this.sel.from, this.sel.to + 1).map((x) => `${x.kind}${x.text}`).join("\n");
    const q = this.box.value().trim() || "Explain this change and point out any problems.";
    const text = `About ${this.where()}${this.commit ? ` (commit ${this.commit})` : ""} (diff, - removed / + added):\n\`\`\`diff\n${body}\n\`\`\`\n${q}`;
    this.askClaude(text, cx, () => this.box.set_value(""));
  }

  openUrl(url = this.r.url) {
    if (url) exec("open", [url]).catch(() => exec("xdg-open", [url]).catch(() => {}));
  }

  // ---- drawing ----

  button(t, id, label, onClick, { primary = false, danger = false, disabled = false, tooltip = null } = {}) {
    return div().id(id).flex_none().h(26).px(10).flex().items_center().rounded(6).text_size(11.5)
      .when(primary, (e) => e.bg(disabled ? t.raised : t.solid).text_color(disabled ? t.dim : t.solid_foreground))
      .when(!primary, (e) => e.border_1().border_color(danger ? t.ansi1 : t.border).text_color(disabled ? t.dim : danger ? t.ansi1 : t.foreground))
      .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.opacity(0.85)).on_click((_e, cx) => onClick(cx)))
      .when(Boolean(tooltip), (e) => e.tooltip(tooltip))
      .child(label);
  }

  pal(t) {
    if (this.palT !== t) { this.palT = t; this.palC = palette(settings().dark === false ? "theme" : PALETTE, t); }
    return this.palC;
  }

  code(x, t) {
    const pal = this.pal(t);
    return h_flex().flex_1().min_w(0).whitespace_nowrap()
      .children((x.spans ?? [{ text: x.text, cls: "" }]).map((k) => div().flex_none().whitespace_nowrap()
        .when(Boolean(k.cls) && Boolean(pal[k.cls]), (e) => e.text_color(pal[k.cls])).child(k.text || " ")));
  }

  row(x, i, t, marks) {
    const sel = this.sel && i >= this.sel.from && i <= this.sel.to;
    if (x.kind === "@") return div().w_full().h(ROW).flex_none().px(12).truncate().bg(t.raised).text_color(t.dim).child(x.text);
    const m = keysOf(x).map((k) => marks.get(k)).find(Boolean);
    const outside = this.commentable && !keysOf(x).some((k) => this.commentable.has(k));
    return h_flex().w_full().h(ROW).flex_none().cursor_pointer()
      .when(x.kind === "+", (e) => e.bg(t.ansi2 + "1c")).when(x.kind === "-", (e) => e.bg(t.ansi1 + "1c"))
      .when(sel, (e) => e.bg(t.selection))
      .hover((s) => s.bg(t.hover))
      .when(Boolean(outside), (e) => e.opacity(0.75))
      .child(div().w(18).flex_none().text_center().text_color(m?.drafts ? t.accent : m?.stops ? t.ansi5 : t.muted)
        .child(m ? (m.drafts ? "●" : m.threads ? "◆" : "✦") : ""))
      .child(div().w(40).flex_none().pr(6).text_right().text_color(t.dim).child(x.old == null ? "" : String(x.old)))
      .child(div().w(40).flex_none().pr(6).text_right().text_color(t.dim).child(x.new == null ? "" : String(x.new)))
      .child(div().w(14).flex_none().text_color(x.kind === "+" ? t.ansi2 : x.kind === "-" ? t.ansi1 : t.dim).child(x.kind === " " ? "" : x.kind))
      .child(this.code(x, t));
  }

  // Line of a pending comment: the number GitHub posts it on.
  draftAt(d) { return `${d.anchor.path}:${d.anchor.kind === "-" ? d.anchor.old : d.anchor.new}`; }

  // Opens the inline editor on a pending comment's line, ready to change its text.
  editDraft(d, cx) {
    const a = d.anchor;
    this.menu = false;
    this.goTo({ path: a.path, line: a.kind === "-" ? a.old : a.new, side: a.kind === "-" ? "old" : "new" }, false, cx, d);
  }

  // The finish preflight: the summary, every pending comment to change or drop, then how it
  // is sent. The choices follow the pull request as last read, so a merged or closed PR, my
  // own PR, or an approval I already gave cannot be sent into.
  submitMenu(t) {
    const d = this.detail, why = this.cantSubmit();
    const canReview = Boolean(d?.canApprove);
    const choices = [["COMMENT", "Comment", "General feedback", false],
      ["APPROVE", "Approve", d?.approvedByMe ? "Already approved" : "Comments and your approval", !canReview || Boolean(d?.approvedByMe)],
      ["REQUEST_CHANGES", "Request changes", "Must be addressed before merging", !canReview]];
    const panel = v_flex().id("rv-submit-panel").w(420).max_h(560).p(12).gap(8).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
      // A press anywhere else closes it. The handler sits on this plain element: a Popup
      // takes no pointer handlers of its own.
      .on_mouse_down_out((_e, cx) => { this.menu = false; cx.notify(); })
      .child(div().text_size(12).font_semibold().child(`Finish review · ${this.drafts.length} draft${this.drafts.length === 1 ? "" : "s"}`))
      .child(div().id("rv-summary").rounded(6).border_1().border_color(t.border).p(6).cursor_text()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Textarea.new(this.summary).w_full().text_size(12).text_color(t.foreground)))
      .when(this.drafts.length > 0, (e) => e.child(v_flex().id("rv-drafts").max_h(200).overflow_y_scrollbar().gap(4)
        .children(this.drafts.map((x, i) => v_flex().id(`rv-draft-${i}`).gap(4).p(6).rounded(6).bg(t.raised)
          .child(h_flex().gap(8).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.accent).child(this.draftAt(x)))
            .child(div().id(`rv-draft-ed-${i}`).flex_none().text_size(11).text_color(t.accent).cursor_pointer()
              .on_click((_e, cx) => this.editDraft(x, cx)).child("Edit"))
            .child(div().id(`rv-draft-rm-${i}`).flex_none().text_size(11).text_color(t.dim).cursor_pointer()
              .on_click((_e, cx) => this.removeDraft(x.id, cx)).child("Remove")))
          .child(div().text_size(11.5).child(x.body))))))
      .children(choices.map(([k, label, hint, off]) => h_flex().id(`rv-ev-${k}`).gap(8).items_center().px(4).py(3).rounded(5)
        .when(!off, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.event = k; cx.notify(); }))
        .when(off, (e) => e.opacity(0.5))
        .child(div().size(12).flex_none().rounded(6).border_1().border_color(this.event === k ? t.accent : t.dim)
          .when(this.event === k, (e) => e.bg(t.accent)))
        .child(div().text_size(12).child(label))
        .child(div().text_size(10.5).text_color(t.dim).child(hint))))
      .when(Boolean(why), (e) => e.child(div().text_size(11).text_color(t.blocked).child(why)))
      .child(h_flex().justify_end().child(this.button(t, "rv-submit-go", this.busy === "Submit review" ? "Submitting…" : "Submit review",
        (cx) => this.submit(cx), { primary: true, disabled: Boolean(this.busy) || Boolean(why) })));
    // A Popup, not a Popover: the base Popover owns the keyboard (Space activates and
    // dismisses it), which closed this form mid-word and blurred the summary. A Popup owns
    // nothing, so the textarea keeps every key; the trigger and the outside press are ours.
    return Popup.new("rv-submit", div().id("rv-submit-trigger").flex_none().h(26).px(10).flex().items_center().gap(6).rounded(6).text_size(11.5)
        .bg(t.solid).text_color(t.solid_foreground).cursor_pointer().on_click((_e, cx) => { this.menu = !this.menu; cx.notify(); })
        .child(`Finish review · ${this.drafts.length} draft${this.drafts.length === 1 ? "" : "s"} ▾`))
      .anchor("top_right")
      .when(Boolean(this.menu), (e) => e.content(panel));
  }

  checksChip(t) {
    const list = this.pr?.checks ?? [];
    if (!list.length) return null;
    const order = { failed: 0, running: 1, pending: 2, success: 3, skipped: 4 };
    const sorted = [...list].sort((a, b) => order[a.state] - order[b.state]);
    const failed = list.filter((c) => c.state === "failed"), waiting = list.filter((c) => c.state === "running" || c.state === "pending");
    const status = failed.length ? "failed" : waiting.length ? "running" : "success";
    const [icon, color] = CHECK_LOOK[status];
    const label = failed.length ? `${failed.length} failed` : waiting.length ? `${waiting.length} running` : "Checks passed";
    const runs = [...new Set(failed.map((c) => c.run).filter(Boolean))];
    const panel = v_flex().id("rv-checks-panel").w(400).max_h(420).overflow_y_scrollbar().p(8).gap(2).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
      .child(h_flex().px(4).pb(4).gap(8).items_center()
        .child(div().flex_1().text_size(11.5).text_color(t.muted).child(`${list.length} checks · ${label}`))
        .when(runs.length > 0, (e) => e.child(this.button(t, "rv-rerun", this.busy === "Re-run failed" ? "Re-running…" : "Re-run failed",
          (cx) => this.act("Re-run failed", () => host.rerunFailed(this.repo, runs), cx, (cx) => this.pollRequest(cx)),
          { disabled: Boolean(this.busy), tooltip: "Re-run the failed GitHub Actions jobs" }))))
      .children(sorted.map((c, i) => {
        const [mark, tone] = CHECK_LOOK[c.state];
        const job = /\/actions\/runs\/\d+\/job\/(\d+)/.exec(c.url ?? "")?.[1];
        return h_flex().id(`rv-check-${i}`).h(28).flex_none().px(4).gap(8).items_center().rounded(5)
          .child(div().w(12).flex_none().text_color(t[tone]).child(mark))
          .child(div().flex_1().min_w(0).truncate().text_size(12).child(c.name))
          .when(c.state === "failed" && Boolean(job), (e) => e.child(this.button(t, `rv-log-${i}`, "Log", () => {
            this.checksMenu = false;
            run("tab.new", { name: `Log: ${c.name}`.slice(0, 40), folder: this.r.clone ?? undefined, argv: host.jobLogArgv(this.repo, job) });
          })))
          .when(Boolean(c.url), (e) => e.child(this.button(t, `rv-flink-${i}`, "↗", () => this.openUrl(c.url))));
      }));
    return Popover.new("rv-checks").open(Boolean(this.checksMenu))
      .on_open_change((o, cx) => { this.checksMenu = o; cx.notify(); })
      .trigger(h_flex().id("rv-checks-trigger").flex_none().h(26).px(8).gap(5).items_center().rounded(6).border_1().border_color(t.border)
        .text_size(11.5).cursor_pointer().hover((s) => s.bg(t.hover))
        .child(div().text_color(t[color]).child(icon)).child(div().text_color(t.muted).child(label)))
      .content(panel);
  }

  // Who approved, asked for changes, commented or is still asked; the author can ask again.
  reviewersChip(t) {
    const list = this.pr?.reviewers ?? [];
    if (!list.length) return null;
    const look = { APPROVED: ["✓", t.ansi2, "approved"], CHANGES_REQUESTED: ["✗", t.ansi1, "changes requested"],
      COMMENTED: ["◆", t.muted, "commented"], DISMISSED: ["–", t.dim, "dismissed"], REQUESTED: ["●", t.dim, "requested"] };
    const approved = list.filter((r) => r.state === "APPROVED").length;
    const panel = v_flex().id("rv-reviewers-panel").w(320).p(8).gap(2).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
      .children(list.map((r, i) => {
        const [mark, color, word] = look[r.state] ?? ["?", t.dim, r.state.toLowerCase()];
        return h_flex().id(`rv-reviewer-${i}`).h(28).flex_none().px(4).gap(8).items_center()
          .child(div().w(12).flex_none().text_color(color).child(mark))
          .child(div().flex_1().min_w(0).truncate().text_size(12).child(r.login))
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(word))
          .when(Boolean(this.pr.mine) && r.state !== "REQUESTED", (e) => e.child(this.button(t, `rv-rereq-${i}`, "Re-request",
            (cx) => this.act("Re-request review", () => host.requestReviewer(this.repo, this.r.number, r.login), cx, (cx) => this.loadRequest(cx)),
            { disabled: Boolean(this.busy) })));
      }));
    return Popover.new("rv-reviewers").open(Boolean(this.reviewersMenu))
      .on_open_change((o, cx) => { this.reviewersMenu = o; cx.notify(); })
      .trigger(h_flex().id("rv-reviewers-trigger").flex_none().h(26).px(8).gap(5).items_center().rounded(6).border_1().border_color(t.border)
        .text_size(11.5).cursor_pointer().hover((s) => s.bg(t.hover))
        .child(div().text_color(t.muted).child(`Reviewers ${approved}/${list.length}`)))
      .content(panel);
  }

  // My own PR, while it is open: the actions its state calls for. The merge itself is the
  // navigation row's primary action; these are the secondary ones.
  authorActions(t) {
    const p = this.pr;
    if (!p?.mine || !p.open) return [];
    const busy = Boolean(this.busy) || !this.refs;
    return [
      p.behind && this.button(t, "rv-update-branch", "Update branch",
        (cx) => this.act("Update branch", () => updateBranch(this.repo, p.id, p.head), cx, (cx) => this.loadRequest(cx)),
        { disabled: busy, tooltip: `Merge ${this.refs?.baseRef ?? this.r.target} into this branch on GitHub` }),
      p.canAutoMerge && !p.ready && !p.draft && this.button(t, "rv-auto-merge", p.autoMerge ? "Turn off auto-merge" : "Merge when ready",
        (cx) => this.act(p.autoMerge ? "Turn off auto-merge" : "Merge when ready",
          () => setAutoMerge({ repo: this.r.repo, number: this.r.number, url: this.r.url, head: p.head }, !p.autoMerge), cx, (cx) => this.loadRequest(cx)),
        { disabled: busy, tooltip: p.autoMerge ? "Stop GitHub from merging this PR on its own" : `GitHub merges ${p.head.slice(0, 8)} once checks and reviews pass` }),
      this.button(t, "rv-draft", p.draft ? "Ready for review" : "Convert to draft",
        (cx) => this.act(p.draft ? "Ready for review" : "Convert to draft", () => setDraft(this.repo, p.id, !p.draft), cx, (cx) => this.loadRequest(cx)),
        { disabled: busy }),
      p.failed && this.button(t, "rv-fix-ci", "Fix CI", (cx) => this.repairWith("ci", cx),
        { disabled: busy, tooltip: "Send the failing checks to an agent in this PR's worktree" }),
      (p.changesRequested || this.threads.some((th) => !th.resolved)) && this.button(t, "rv-fix-comments", "Address comments",
        (cx) => this.repairWith("comments", cx), { disabled: busy, tooltip: "Send the review feedback to an agent in this PR's worktree" }),
    ].filter(Boolean);
  }

  // After the merge: the branch and the worktree can go. There is no review action left.
  mergedActions(t) {
    const p = this.pr, busy = Boolean(this.busy);
    if (!p?.mine || !p.merged) return [];
    return [
      Boolean(p.branchRef) && !p.fork && this.button(t, "rv-delete-branch", `Delete ${p.branch}`,
        (cx) => this.act("Delete branch", () => deleteBranch(this.repo, p.branchRef), cx, (cx) => this.loadRequest(cx)),
        { danger: true, disabled: busy, tooltip: "Delete the merged branch on GitHub" }),
      Boolean(this.local) && this.button(t, "rv-cleanup", "Clean up worktree", () => this.cleanUp(),
        { tooltip: "Show it in Worktrees, which removes it once nothing is left unpushed" }),
    ].filter(Boolean);
  }


  // The Worktrees panel lists the focused space's checkout and guards removal; show it there.
  cleanUp() {
    const space = spaceAt(this.local, this.r.on) ?? spaceAt(this.r.clone, this.r.on);
    if (space) run("space.select", { id: space.id });
    run("layout.select", { stack: "panel-body", child: "worktrees" });
    run("layout.show", { id: "panel" });
  }

  merge(cx) {
    const p = this.pr;
    if (!p?.ready || !this.refs) return;
    this.act("Merge", () => mergePR({ repo: this.r.repo, number: this.r.number, url: this.r.url, head: p.head, target: this.refs.baseRef }),
      cx, (cx) => { this.confirm = null; this.loadRequest(cx); }, () => { this.confirm = null; });
  }

  repairWith(kind, cx) {
    const p = this.pr;
    this.act(kind === "ci" ? "Fix CI" : "Address comments", async () => (await repairOrPick({
      url: this.r.url, repo: this.r.repo, number: this.r.number, headRepo: p.headRepo, branch: p.branch, head: p.head, target: this.refs.baseRef,
    }, kind)) ?? "No clone chosen", cx, (cx) => this.findLocal(cx));
  }

  // ---- the PR's local worktree ----

  // The worktree that has this PR's branch, in the clone the tab reads.
  findLocal(cx) {
    if (!this.r.clone || !this.pr) return;
    cx.spawn(async (cx) => {
      const path = await worktreeOf(this.r.clone, this.r.on, localBranch({ ...this.pr, number: this.r.number })).catch(() => null);
      if (path !== this.local) { this.local = path; cx.notify(); }
    });
  }

  checkOut(cx) {
    const p = this.pr;
    if (!p) return;
    this.act("Check out", async () => {
      const w = await checkout({ host: this.r.host, repo: this.r.repo, number: this.r.number, branch: p.branch, fork: p.fork, target: this.refs?.baseRef ?? this.r.target,
        clone: this.r.clone, on: this.r.on });
      if (!w) return "No clone chosen";
      this.local = w.path;
      await openSpace(w, `${this.r.repo.split("/").pop()}#${this.r.number}`, cx);
      return w.made ? `Checked out ${localBranch({ ...p, number: this.r.number })} in ${w.path}` : `Opened ${w.path}`;
    }, cx);
  }

  goToLocal(cx) {
    const path = this.local;
    this.act("Go to worktree", () => openSpace({ path, on: this.r.on, clone: this.r.clone }, `${this.r.repo.split("/").pop()}#${this.r.number}`, cx), cx);
  }

  guideButton(t) {
    const g = this.guide;
    if (this.api) return null;
    const open = (g.guide?.stops ?? []).filter((s) => !this.stopState(s)).length;
    const label = g.state === "running" ? `✦ Writing guide… ${ago(g.since)}`
      : g.state === "ready" ? `✦ Guide ${open}/${g.guide.stops.length}` : g.state === "failed" ? "✦ Guide failed: retry" : "✦ Write guide";
    return this.button(t, "rv-guide", label, (cx) => {
      if (g.state === "ready") { this.showGuide = !this.showGuide; cx.notify(); }
      else if (g.state !== "running") this.runGuide(cx);
      else { this.showGuide = true; cx.notify(); }
    }, { disabled: Boolean(this.busy) && g.state !== "ready", tooltip: g.state === "failed" ? g.error : "Claude walks you through the change: what to read first and what to check" });
  }

  // The author's primary action: the merge, with its confirmation in place.
  mergeAction(t) {
    const p = this.pr;
    if (!p?.mine || !p.open) return null;
    const busy = Boolean(this.busy) || !this.refs;
    if (this.confirm !== "merge" && (p.changesRequested || this.threads.some(th => !th.resolved))) {
      return this.button(t, "rv-read-feedback", "Read feedback", cx => this.openThreads(this.threads.some(th => !th.resolved), cx), { primary: true });
    }
    if (this.confirm !== "merge") {
      return p.ready ? this.button(t, "rv-merge", "Merge…", (cx) => { this.confirm = "merge"; cx.notify(); }, { primary: true, disabled: busy }) : null;
    }
    return h_flex().flex_none().gap(8).items_center()
      .child(div().flex_none().max_w(320).truncate().text_size(11.5).child(`Merge into ${this.refs?.baseRef ?? this.r.target} at ${p.head.slice(0, 8)}?`))
      .child(this.button(t, "rv-merge-go", this.busy === "Merge" ? "Merging…" : "Confirm merge", (cx) => this.merge(cx), { primary: true, disabled: busy }))
      .child(this.button(t, "rv-merge-x", "Cancel", (cx) => { this.confirm = null; cx.notify(); }));
  }

  // Is this pane too narrow for the diff, the file list and the guide side by side?
  compact() { return (this.paneWidth ?? WIDE) < WIDE; }

  // The queue panel is on screen (the user may have opened it; resizing never closes it).
  queueShown() {
    const find = (n) => n?.id === "panel" ? n : (n?.children ?? []).map(find).find(Boolean);
    const panel = find(layout());
    return Boolean(panel) && !panel.hidden;
  }

  // Every tool that is not part of the 2-row header's steady state. Reachable in ⋯ at any width,
  // so nothing is lost to a narrow pane.
  extraTools(t) {
    const origin = Boolean(shared(`review.origin:${this.r.url?.toLowerCase()}`));
    return [
      this.drafts.length > 0 && this.button(t, "rv-discard", this.confirm === "discard" ? "Discard all drafts?" : "Discard drafts…",
        cx => { if (this.confirm === "discard") this.discard(cx); else { this.confirm = "discard"; cx.notify(); } },
        { danger: this.confirm === "discard", disabled: Boolean(this.busy) }),
      this.compact() && this.reviewersChip(t),
      this.guideButton(t),
      ...(this.pr?.merged ? this.mergedActions(t) : this.authorActions(t)),
      Boolean(this.local) && this.button(t, "rv-local", "Go to worktree", (cx) => this.goToLocal(cx), { disabled: Boolean(this.busy), tooltip: this.local }),
      Boolean(this.local) && this.button(t, "rv-diffr", "diffr", () => openDiffr(this.local, this.r.on), { tooltip: "Review the worktree's changes in diffr beside its agent" }),
      !this.local && Boolean(this.pr?.open) && this.button(t, "rv-checkout", this.busy === "Check out" ? "Checking out…" : "Check out",
        (cx) => this.checkOut(cx), { disabled: Boolean(this.busy), tooltip: "Make a worktree of this PR's branch and open it with an agent" }),
      Boolean(this.r.url) && this.button(t, "rv-web", "GitHub ↗", () => this.openUrl()),
      this.button(t, "rv-claude", "Ask Claude", (cx) => this.askClaude(this.box.value().trim() || "Give me a short orientation: what this PR changes, where the risk is, and what you'd check first.", cx, () => this.box.set_value("")),
        { disabled: Boolean(this.busy), tooltip: "Open Claude beside the diff with this PR as context (or ask the one already here)" }),
      origin && this.button(t, "rv-queue", "Back to queue", () => backToQueue(this.r), { tooltip: "Show the pull requests waiting for you" }),
      this.compact() && this.queueShown() && this.button(t, "rv-queue-hide", "Hide queue", () => run("layout.hide", { id: "panel" }),
        { tooltip: "Give the review the full width" }),
    ].filter(Boolean);
  }

  overflowMenu(t, items) {
    const panel = v_flex().id("rv-more-panel").w(240).p(6).gap(2).rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
      .children(items.map((item, i) => v_flex().id(`rv-more-${i}`).w_full().items_start().child(item)));
    return Popover.new("rv-more").open(Boolean(this.moreMenu))
      .on_open_change((o, cx) => { this.moreMenu = o; cx.notify(); })
      .trigger(div().id("rv-more-trigger").flex_none().h(26).px(10).flex().items_center().rounded(6).border_1().border_color(t.border)
        .text_size(11.5).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("More actions").child("⋯"))
      .content(panel);
  }

  // Row one: who the PR is, then what its state asks of me. Checks and reviewers stay visible:
  // a failed check is the first thing a reviewer needs to see. Everything occasional is in ⋯.
  identityRow(t) {
    const r = this.r, d = this.detail, room = !this.compact();
    const stale = Boolean(this.refs && this.head && this.refs.head !== this.head);
    const branch = this.pr?.branch ?? r.branch, target = this.refs?.baseRef ?? r.target;
    const author = d?.author ?? r.author;
    const where = [author, branch && target ? `${branch} → ${target}` : branch ?? target].filter(Boolean).join(" · ");
    const extras = this.extraTools(t);
    const status = this.busy ? `${this.busy}…` : this.pr?.merged ? "Merged" : this.pr && !this.pr.open ? "Closed" : this.pr?.status;
    const primary = this.pr?.open && !this.pr.mine ? this.submitMenu(t) : this.mergeAction(t);
    return h_flex().h(40).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().flex_none().text_color(t.accent).text_size(12).child(`${r.repo}#${r.number}`))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().min_w(0).truncate().font_semibold().child(d?.title ?? r.title ?? `${r.repo}#${r.number}`))
        .when(room && Boolean(where), (e) => e.child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(where))))
      .when(room, (e) => e
        .child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${this.files.reduce((n, f) => n + f.add, 0)}`))
        .child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${this.files.reduce((n, f) => n + f.del, 0)}`)))
      .when((room || !this.pr?.open) && Boolean(status), (e) => e.child(div().flex_none().max_w(180).truncate().text_size(11).text_color(t.dim).child(status)))
      .when(Boolean(primary), (e) => e.child(primary))
      .when(stale, (e) => e.child(this.button(t, "rv-update", "Update", (cx) => this.update(cx), { primary: true, tooltip: "New commits were pushed: fetch them" })))
      .children([this.checksChip(t), room && this.reviewersChip(t)].filter(Boolean))
      .when(extras.length > 0, (e) => e.child(this.overflowMenu(t, extras)));
  }

  // The guide: summary, then stops in reading order. Go jumps to a stop's line; a stop with a
  // suggested comment can be accepted as a pending comment, opened to edit first, or dropped.
  guidePanel(t, full = false) {
    const g = this.guide, sev = SEVERITY(t);
    let body;
    if (g.state === "running") body = [div().p(12).text_size(12).text_color(t.dim).child(`Claude is reading the change (${ago(g.since)} so far). This takes a minute or two.`)];
    else if (g.state === "failed") body = [div().p(12).text_size(12).text_color(t.ansi1).child(g.error ?? "The guide failed.")];
    else if (g.state !== "ready") body = [div().p(12).text_size(12).text_color(t.dim).child("No guide yet: Write guide.")];
    else {
      const gd = g.guide;
      body = [
        v_flex().flex_none().px(12).py(8).gap(4)
          .when(Boolean(gd.risk), (e) => e.child(div().text_size(11).text_color({ high: t.ansi1, medium: t.blocked, low: t.ansi2 }[gd.risk] ?? t.muted).child(`Risk: ${gd.risk}`)))
          .child(div().w_full().text_size(12).child(TextView.markdown("rv-g-sum", gd.summary || " ").scrollable(false))),
        ...gd.stops.map((s, i) => {
          const state = this.stopState(s);
          return v_flex().id(`rv-stop-${i}`).flex_none().w_full().min_w(0).px(12).py(8).gap(4).border_t(1).border_color(t.border)
            .when(state === "dropped" || state === "accepted", (e) => e.opacity(0.5))
            .child(h_flex().gap(8).items_center().text_size(11.5)
              .child(div().flex_none().text_color(state ? t.ansi2 : t.dim).child(state ? "✓" : `${i + 1}.`))
              .child(div().flex_1().min_w(0).truncate().font_semibold().child(s.title))
              .when(Boolean(s.severity), (e) => e.child(div().px(5).rounded(4).border_1().border_color(sev[s.severity] ?? t.border).text_size(10.5).text_color(sev[s.severity] ?? t.muted).child(s.severity)))
              .child(this.button(t, `rv-go-${i}`, "Go", (cx) => this.goTo(s, false, cx), { tooltip: `${s.path}:${s.line ?? ""}` })))
            .child(div().id(`rv-stop-loc-${i}`).text_size(11).text_color(t.accent).cursor_pointer().truncate().on_click((_e, cx) => this.goTo(s, false, cx))
              .child(`${s.path}${s.line ? `:${s.line}` : ""}${s.side === "old" ? " (old)" : ""}`))
            .when(Boolean(s.why), (e) => e.child(div().w_full().text_size(11.5).text_color(t.muted).child(TextView.markdown(`rv-g-why-${i}`, s.why).scrollable(false))))
            .when(Boolean(s.lookFor), (e) => e.child(v_flex().w_full().gap(2)
              .child(div().text_size(10.5).text_color(t.dim).child("CHECK"))
              .child(div().w_full().text_size(11.5).child(TextView.markdown(`rv-g-look-${i}`, s.lookFor).scrollable(false)))))
            .when(Boolean(s.comment), (e) => e.child(v_flex().w_full().gap(4).p(6).rounded(6).bg(t.raised)
              .child(div().text_size(10.5).text_color(t.ansi5).child("✦ SUGGESTED COMMENT"))
              .child(div().w_full().text_size(11.5).child(TextView.markdown(`rv-g-c-${i}`, s.comment).scrollable(false)))
              .when(state !== "accepted" && state !== "dropped", (e) => e.child(h_flex().gap(6).justify_end()
                .child(this.button(t, `rv-sopen-${i}`, "Open", (cx) => this.goTo(s, true, cx), { tooltip: "Go to the line with this text in the box, to edit first" }))
                .child(this.button(t, `rv-sacc-${i}`, "Accept", (cx) => this.acceptStop(s, cx), { primary: true, disabled: Boolean(this.busy), tooltip: "Add as a pending review comment" }))
                .child(this.button(t, `rv-sdrop-${i}`, "Drop", (cx) => { this.setStopState(s, "dropped"); cx.notify(); }))))));
        }),
        ...(gd.wrapUp ? [v_flex().flex_none().px(12).py(8).gap(2).border_t(1).border_color(t.border)
          .child(div().text_size(10.5).text_color(t.dim).child("BEFORE YOU APPROVE"))
          .child(div().w_full().text_size(11.5).child(TextView.markdown("rv-g-wrap", gd.wrapUp).scrollable(false)))] : []),
      ];
    }
    return v_flex().id("rv-guide-panel").when(!full, (e) => e.w(380).flex_none().border_l(1)).h_full().min_h(0).bg(t.surface)
      .child(h_flex().h(34).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().text_size(11.5).font_semibold().text_color(t.ansi5).child("✦ Review guide"))
        .when(g.state === "ready" || g.state === "failed", (e) => e.child(div().id("rv-guide-again").text_size(11).text_color(t.dim).cursor_pointer()
          .on_click((_e, cx) => this.runGuide(cx)).child("Rewrite")))
        .child(div().id("rv-guide-x").text_size(11).text_color(t.dim).cursor_pointer().on_click((_e, cx) => { this.showGuide = false; cx.notify(); }).child("Hide")))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("rv-guide-list").absolute().inset_0().overflow_y_scroll().track_scroll(this.guideScroll).children(body))
        .child(Scrollbar.vertical("rv-guide-list").absolute().inset_0()));
  }

  fileThreads() {
    if (this.commit || this.scopeLoading || !this.threads.length || this.blocked()) return null;
    const { rows, threads, open } = this;
    if (this.threadRows?.rows === rows && this.threadRows.threads === threads && this.threadRows.open === open) return this.threadRows.byRow;
    const anchors = new Map(), byRow = new Map();
    for (const th of threads) {
      if (th.path !== open || th.outdated || th.resolved || th.line == null) continue;
      const key = `${th.side}:${th.line}`;
      if (!anchors.has(key)) anchors.set(key, []);
      anchors.get(key).push(th);
    }
    if (anchors.size) rows.forEach((row, i) => {
      if (row.kind === "@") return;
      for (const key of keysOf(row)) {
        const group = anchors.get(key);
        if (group) byRow.set(i, (byRow.get(i) ?? []).concat(group));
      }
    });
    this.threadRows = { rows, threads, open, byRow: byRow.size ? byRow : null };
    return this.threadRows.byRow;
  }

  inlineThread(t, th) {
    return v_flex().id(`rv-open-${th.id}`).w_full().h(threadHeight(th)).flex_none().pl(32).pr(12).py(6).gap(3)
      .bg(t.surface).border_l(2).border_color(t.blocked)
      .child(div().text_size(10.5).text_color(t.blocked).child("Unresolved"))
      .child(v_flex().id(`rv-notes-${th.id}`).flex_1().min_h(0).overflow_y_scrollbar().gap(4)
        .children(th.notes.map((note, i) => v_flex().flex_none().gap(2)
          .child(div().text_size(11).font_semibold().child(note.author))
          .child(div().text_size(12).child(TextView.markdown(`rv-inline-${th.id}-${i}`, note.body || " ").scrollable(false))))));
  }

  selectedThreads() {
    if (!this.sel || this.commit || this.scopeLoading || this.blocked()) return [];
    const keys = keysOf(this.rows[this.sel.to]);
    return this.threads.filter(th => th.path === this.open && !th.outdated && keys.includes(`${th.side}:${th.line}`));
  }

  diffList(t, marks) {
    const rows = this.rows, slot = this.sel && this.anchor() ? this.sel.to + 1 : -1;
    const count = rows.length + (slot >= 0 ? 1 : 0);
    let sizes = ROW;
    const byRow = this.fileThreads();
    if (slot >= 0 || byRow) {
      const height = slot >= 0 ? this.editorHeight() : 0;
      if (this.slot?.index !== slot || this.slot.count !== count || this.slot.height !== height || this.slot.byRow !== byRow) {
        const heights = Array(count).fill(ROW);
        if (slot >= 0) heights[slot] = height;
        if (byRow) for (const [i, group] of byRow) {
          if (i + 1 !== slot) heights[i + (slot >= 0 && i >= slot ? 1 : 0)] += group.reduce((sum, th) => sum + threadHeight(th), 0);
        }
        this.slot = { index: slot, count, height, heights, byRow };
      }
      sizes = this.slot.heights;
    }
    const index = i => slot >= 0 && i > slot ? i - 1 : i;
    return v_virtual_list("rv-diff", count, sizes, i => i === slot ? "editor" : String(index(i)), range => {
      const shown = [];
      for (let i = range.start; i < range.end; i++) {
        if (i === slot) { shown.push(div().w_full().h_full().child(this.inlineEditor)); continue; }
        const n = index(i), row = this.row(rows[n], n, t, marks), group = n + 1 !== slot && byRow?.get(n);
        shown.push(group ? v_flex().w_full().child(row).children(group.map(th => this.inlineThread(t, th))) : row);
      }
      return shown;
    }).on_item_click((key, cx) => { if (key !== "editor") this.select(Number(key), this.shift, cx); }).track_scroll(this.diffScroll).size_full();
  }

  // The inline editor's home: the threads and pending comments on the selected line, the box,
  // and what Save pending / Post now do. Drawn as a list item right after its row, so its
  // height is stated and the rows above never move.
  editorHeight() {
    const a = this.sel && this.anchor();
    if (!a) return 0;
    const key = anchorKey(a);
    const n = this.selectedThreads().length
      + this.drafts.filter((d) => d.anchor.path === this.open && anchorKey(d.anchor) === key).length;
    return 40 + EDITOR_BAR + EDITOR_BOX + EDITOR_ACT + (n ? 8 + EDITOR_MSGS : 0) + (this.lineBlocked() ? 32 : 0);
  }

  // The editor under the selected row.
  composer(t) {
    const a = this.anchor();
    if (!a) return div();
    const key = anchorKey(a);
    const here = this.selectedThreads();
    const pending = this.commit ? [] : this.drafts.filter((d) => d.anchor.path === this.open && anchorKey(d.anchor) === key);
    const blocked = this.lineBlocked(), canPost = !blocked && !this.busy;
    const editing = this.editing && this.drafts.find(d => d.id === this.editing);
    return v_flex().w_full().flex_none().gap(8).p(8).bg(t.surface).border_t(1).border_color(t.border)
      .on_click(() => this.refreshEditor())
      .child(h_flex().h(EDITOR_BAR).gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.accent).child(this.where()))
        .when(Boolean(editing), (e) => e.child(div().flex_none().text_size(10.5).px(5).rounded(4).bg(t.accent + "30").text_color(t.accent).child("editing a draft")))
        .child(div().id("rv-sel-x").flex_none().text_size(11).text_color(t.dim).cursor_pointer()
          .on_click((_e, cx) => this.closeEditor(cx)).child("Esc ✕")))
      .when(here.length + pending.length > 0, (e) => e.child(v_flex().id("rv-here").h(EDITOR_MSGS).overflow_y_scrollbar().gap(6)
        .children(here.map((th, i) => v_flex().gap(4).p(6).rounded(6).border_1().border_color(this.replyTo === th ? t.accent : t.border)
          .children(th.notes.map((n, k) => v_flex().gap(2)
            .child(h_flex().gap(6).text_size(10.5).child(div().font_semibold().child(n.author)).child(div().text_color(t.dim).child(ago(n.at))))
            .child(div().text_size(11.5).child(TextView.markdown(`rv-h-${th.id}-${k}`, n.body || " ")))))
          .child(h_flex().gap(12).text_size(11)
            .child(div().id(`rv-th-reply-${i}`).text_color(t.accent).cursor_pointer()
              .on_click((_e, cx) => { this.editing = null; this.replyTo = this.replyTo === th ? null : th; this.box.focus(); cx.notify(); })
              .child(this.replyTo === th ? "Cancel reply" : "Reply"))
            .child(div().id(`rv-th-res-${i}`).text_color(t.muted).cursor_pointer()
              .on_click((_e, cx) => this.resolveThread(th, cx)).child(th.resolved ? "Unresolve" : "Resolve"))
            .when(th.resolved, (e) => e.child(div().text_color(t.ansi2).child("resolved"))))))
        .children(pending.map((d, i) => h_flex().gap(6).items_start()
          .child(div().flex_none().text_size(10.5).px(5).rounded(4).bg(t.accent + "30").text_color(t.accent).child(this.editing === d.id ? "editing" : "draft"))
          .child(div().flex_1().min_w(0).text_size(11.5).child(d.body))
          .child(div().id(`rv-ed-${i}`).flex_none().text_size(11).text_color(t.accent).cursor_pointer()
            .on_click((_e, cx) => this.editDraft(d, cx)).child("Edit"))
          .child(div().id(`rv-rm-${i}`).flex_none().text_size(11).text_color(t.dim).cursor_pointer()
            .on_click((_e, cx) => this.removeDraft(d.id, cx)).child("✕"))))))
      .child(div().h(EDITOR_BOX).child(div().id("rv-box").h_full().rounded(6).border_1().border_color(t.accent).p(6).cursor_text()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Textarea.new(this.box).w_full().h_full().text_size(12).text_color(t.foreground))))
      .when(Boolean(blocked), (e) => e.child(div().text_size(11).text_color(t.blocked).child(blocked)))
      .child(h_flex().h(EDITOR_ACT).gap(8).items_center()
        .child(this.button(t, "rv-ask", "Ask Claude", (cx) => this.ask(cx), { disabled: Boolean(this.busy), tooltip: "Send these lines and your text to Claude" }))
        .child(div().flex_1())
        .when(Boolean(this.replyTo), (e) => e
          .child(this.button(t, "rv-reply-go", "Reply", (cx) => this.replyThread(this.replyTo, this.box, cx), { primary: true, disabled: Boolean(this.busy), tooltip: "Post a reply in this thread now" })))
        .when(Boolean(editing), (e) => e
          .child(this.button(t, "rv-edit-x", "Cancel", (cx) => this.closeEditor(cx)))
          .child(this.button(t, "rv-edit-go", "Save draft", (cx) => this.saveEdit(cx), { primary: true })))
        .when(!this.replyTo && !editing, (e) => e
          .child(this.button(t, "rv-single", "Post now", (cx) => this.single(cx), { disabled: !canPost, tooltip: "Posts this comment on its own, not in the review" }))
          .child(this.button(t, "rv-draft", "Add to review", (cx) => this.addToReview(cx),
            { primary: true, disabled: !canPost, tooltip: "Kept as a draft until you finish the review" }))));
  }

  // A bar under the diff when no line is selected: where the review stands, and what it can do.
  hintBar(t) {
    const marked = this.files.filter((f) => this.reviewed(f.path)).length;
    return h_flex().flex_none().px(12).py(6).gap(10).items_center().border_t(1).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
        .child("Click a line (shift-click for a range) to comment in place."))
      .child(div().flex_none().text_size(11).text_color(t.muted).child(`${marked}/${this.files.length} reviewed`))
      .child(this.button(t, "rv-mark", this.reviewed(this.open) ? "✓ Reviewed · mark next" : "Mark reviewed & next",
        (cx) => this.markAndNext(this.open, cx), { disabled: Boolean(this.commit) || !this.ids.get(this.open), tooltip: "Mark this revision and open the next unreviewed file" }));
  }

  // Leaves the editor without keeping text: back to the row, keyboard to the pane.
  closeEditor(cx) {
    this.sel = null; this.editing = null; this.replyTo = null; this.box.set_value("");
    this.view.handle.focus(); cx.notify();
  }

  commitPicker(t) {
    if (this.api) return div().text_color(t.dim).child("GitHub's patches");
    const selected = this.commits.find((c) => c.sha === this.commit);
    const choices = [{ sha: null, title: `All commits · ${this.commits.length}` }, ...this.commits];
    const panel = div().w(460).h(Math.min(340, choices.length * 32 + 8)).relative().rounded(8).bg(t.popover).border_1().border_color(t.border).shadow_md()
      .child(v_flex().id("rv-commit-list").absolute().inset_0().overflow_y_scroll().p(4)
        .children(choices.map((c) => h_flex().id(`rv-commit-${c.sha ?? "all"}`).h(32).flex_none().px(8).gap(8).items_center().rounded(5)
          .when(this.commit === c.sha, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => this.chooseCommit(c.sha, cx)).tooltip(c.title)
          .when(Boolean(c.sha), (e) => e.child(div().flex_none().text_color(t.accent).child(c.sha.slice(0, 8))))
          .child(div().flex_1().min_w(0).truncate().child(c.title)))))
      .child(Scrollbar.vertical("rv-commit-list").absolute().inset_0());
    return Popover.new("rv-commit-picker").open(Boolean(this.commitMenu))
      .on_open_change((open, cx) => { this.commitMenu = open && !this.busy && !this.loading; cx.notify(); })
      .trigger(div().id("rv-commit-trigger").h(26).max_w(400).px(8).flex().items_center().rounded(5).border_1().border_color(t.border).cursor_pointer()
        .child(div().truncate().child(selected ? `${selected.sha.slice(0, 8)} · ${selected.title} ▾` : "All commits ▾")))
      .content(panel);
  }

  fileList(t, draftFiles, threadFiles) {
    const rows = this.fileMode === "tree" ? fileTree(this.files, this.collapsed)
      : this.files.map((file) => ({ kind: "file", name: file.path, path: file.path, depth: 0, add: file.add, del: file.del, file }));
    return v_flex().when(this.compact(), e => e.w_full()).when(!this.compact(), e => e.w(280)).h_full().flex_none().min_h(0).border_r(1).border_color(t.border)
      .child(h_flex().h(34).flex_none().px(8).gap(6).items_center()
        .child(div().flex_1().text_size(11).text_color(t.dim).child(`${this.files.length} files`))
        .when(this.compact(), e => e.child(this.button(t, "rv-close-files", "Back to diff", cx => { this.showFileList = false; cx.notify(); })))
        .children(["list", "tree"].map((mode) => this.button(t, `rv-files-${mode}`, mode === "list" ? "List" : "Tree", (cx) => {
          this.fileMode = mode; setShared("review.fileMode", mode); cx.notify();
        }, { primary: this.fileMode === mode }))))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("rv-files").absolute().inset_0().overflow_y_scroll().p(6).gap(1)
          .children(rows.map((row) => {
            const folder = row.kind === "folder";
            const nd = !this.commit && draftFiles.get(row.path), nt = !this.commit && threadFiles.get(row.path);
            const done = !folder && this.reviewed(row.path);
            return h_flex().id(`rv-${row.kind}-${row.path}`).h(26).flex_none().pl(8 + row.depth * 12).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
              .when(!folder && this.open === row.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                if (folder) { if (this.collapsed.has(row.path)) this.collapsed.delete(row.path); else this.collapsed.add(row.path); cx.notify(); }
                else this.pick(row.path, cx);
              }).tooltip(folder ? `${row.path} · ${row.count} changed files` : row.file.oldPath ? `${row.file.oldPath} → ${row.path}` : row.path)
              .when(!folder && !this.commit, (e) => e.child(div().id(`rv-mark-${row.path}`).w(12).flex_none().text_center().text_color(done ? t.ansi2 : t.dim)
                .hover((s) => s.text_color(done ? t.ansi2 : t.accent))
                .on_click((ev, cx) => { cx.stop_propagation?.(); this.toggleReviewed(row.path, cx); })
                .tooltip(done ? "Reviewed: press to unmark" : "Mark reviewed")
                .child(done ? "✓" : "○")))
              .when(folder, (e) => e.child(div().flex_none().text_color(t.dim).child(row.closed ? "▸" : "▾")))
              .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(done ? t.muted : t.foreground).child(row.name))
              .when(folder, (e) => e.child(div().text_size(10.5).text_color(t.dim).child(String(row.count))))
              .when(Boolean(nd), (e) => e.child(div().text_size(10.5).text_color(t.accent).child(`●${nd}`)))
              .when(Boolean(nt), (e) => e.child(div().text_size(10.5).text_color(t.muted).child(`◆${nt}`)))
              .when(row.add > 0, (e) => e.child(div().text_size(10.5).text_color(t.ansi2).child(`+${row.add}`)))
              .when(row.del > 0, (e) => e.child(div().text_size(10.5).text_color(t.ansi1).child(`−${row.del}`)));
          }))
          .when(!this.files.length, (e) => e.child(div().p(8).text_size(12).text_color(t.dim)
            .child(this.error ?? (this.loading || this.scopeLoading ? "Loading…" : "No changes in this diff")))))
        .child(Scrollbar.vertical("rv-files").absolute().inset_0()));
  }


  render(cx) {
    const t = theme(), r = this.r, marks = this.marks();
    const show = shared("review.show");
    if (show && show.at !== this.shown && show.pr === r.url?.toLowerCase()) {
      this.shown = show.at;
      if (show.view === "unresolved") enterThreads(this, true);
      else if (show.view === "threads") enterThreads(this, false);
      else { this.view_ = viewName(show.view); this.menuId = null; }
    }
    const draftFiles = new Map();
    for (const d of this.drafts) draftFiles.set(d.anchor.path, (draftFiles.get(d.anchor.path) ?? 0) + 1);
    const threadFiles = new Map();
    for (const th of this.threads) threadFiles.set(th.path, (threadFiles.get(th.path) ?? 0) + 1);
    const all = this.detail?.threads ?? [];
    const tabs = h_flex().h(34).flex_none().px(12).gap(10).items_center().border_b(1).border_color(t.border).text_size(11.5)
      .children([["overview", "Overview"], ["files", `Files ${this.files.length || ""}`], ["threads", `Threads ${all.length || ""}`]]
        .map(([k, label]) => div().id(`rv-view-${k}`).px(8).py(4).rounded(5).cursor_pointer()
          .when(this.view_ === k, (e) => e.bg(t.selected).text_color(t.foreground)).when(this.view_ !== k, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover)))
          .on_click((_e, cx) => { this.view_ = k; if (k === "threads") this.openThreads(false, cx); else cx.notify(); }).child(label.trim())))
      .when(this.view_ === "files", (e) => e.child(this.commitPicker(t))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(this.scopeLoading || this.loading ? "Loading diff…" : this.commit
          ? "Single-commit diff · All commits for inline comments" : "")));

    const diff = v_flex().flex_1().h_full().min_w(0).min_h(0)
      .child(h_flex().h(28).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border).text_size(11.5).text_color(t.muted)
        .when(this.compact(), e => e.child(this.button(t, "rv-pick-file", "Choose file", cx => { this.showFileList = true; cx.notify(); })))
        .child(div().flex_1().min_w(0).truncate().child(this.file(this.open)?.oldPath ? `${this.file(this.open).oldPath} → ${this.open}` : (this.open ?? "")))
        .when(!this.api, (e) => e.child(div().id("rv-full").flex_none().px(8).py(1).rounded(5).border_1().border_color(this.full ? t.accent : t.border)
          .text_color(this.full ? t.accent : t.muted).cursor_pointer().tooltip("Show the whole file around the changes")
          .on_click((_e, cx) => {
            this.full = !this.full; this.sel = null;
            const path = this.open;
            if (path) cx.spawn(async (cx) => { try { await this.load(path); } catch (e) { this.error = msg(e); } cx.notify(); });
            cx.notify();
          })
          .child(this.full ? "✓ Full file" : "Full file"))))
      .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(11.5)
        .child(div().id("rv-diff-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(this.width ?? 300).h_full()
            .child(this.diffList(t, marks))))
        .child(Scrollbar.vertical("rv-diff").viewport_from_layout().absolute().inset_0()))
      .when(!this.sel, (e) => e.child(this.hintBar(t)));

    const body = this.view_ === "threads" ? threadsView(this, t)
      : this.view_ === "overview" ? overviewView(this, t)
      : this.compact() && this.showFileList ? this.fileList(t, draftFiles, threadFiles)
      : h_flex().flex_1().min_h(0).items_start().when(!this.compact(), e => e.child(this.fileList(t, draftFiles, threadFiles))).child(diff);
    // Narrow: the guide takes the body instead of a column that squeezes the diff and the
    // file list. Its stops still jump to code, which closes it again (goTo).
    const room = this.compact();

    return v_flex().id("review").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.view.handle)
      .on_size_change(({ width }, cx) => {
        const was = this.compact();
        this.paneWidth = width; // logical px, the units on_size_change reports
        if (this.compact() !== was) cx.notify();
      })
      .on_modifiers_changed((e) => { this.shift = e.modifiers.shift; })
      .on_key_down((e, cx) => {
        this.tab ??= focused()?.tab ?? null;
        if (e.key === "escape" && this.menu) { this.menu = false; cx.stop_propagation(); cx.notify(); }
        else if (e.key === "escape" && (this.sel || this.confirm || this.replyTo || this.editing)) {
          this.sel = null; this.confirm = null; this.replyTo = null; this.replyToId = null; this.editing = null;
          this.view.handle.focus(); cx.stop_propagation(); cx.notify();
        }
      })
      .child(this.identityRow(t))
      .child(tabs)
      .when(Boolean(this.error), (e) => e.child(div().px(14).py(3).text_size(11).text_color(t.ansi1).child(this.error)))
      .when(Boolean(this.note), (e) => e.child(div().px(14).py(3).text_size(11).text_color(/failed/.test(this.note) ? t.ansi1 : t.muted).child(this.note)))
      .child(h_flex().flex_1().min_h(0).items_start()
        .child(v_flex().flex_1().h_full().min_w(0).min_h(0).child(room && this.showGuide ? this.guidePanel(t, true) : body))
        .when(this.showGuide && !room, (e) => e.child(this.guidePanel(t))));
  }
}
