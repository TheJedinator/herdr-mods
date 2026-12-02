// Modified from Herdr's shipped "changes" mod (0.1.8), Apache License 2.0,
// via vytasgavelis/herdr-reviewer (MIT).
//
// diffr: a pull-request style review of one repo, opened as a pane beside the
// agent (`diffr <repo>`: pane.split {mod: "diffr", props: {cwd}}).
// The header's picker chooses what is reviewed: one PR of the stack (this
// checkout's, with uncommitted work, or a lower one at its branch tip, each
// against the PR below it), the whole stack against main, or another recent
// branch's stack. props.branch opens on that branch's stack only; props.pr
// ({number, title, url, base, baseSha, branch, head}, written by `diffr --pr`) shows a
// GitHub PR's head against its base. props.file ({path, state}, `diffr <file>`) shows one
// file, any path, whole, marked with what changed since your last submit (file.js). Every changed file is a row that expands to its
// diff; lockfiles, generated, binary and large files start collapsed.
// Click a line (again for a range, a @@ header for its hunk) to comment; the
// right-click on a file row comments on the whole file; right-click a line to ask
// about it. Submit comment sends every new comment and reply to the agent in
// this tab (ask.js, dialog.js). Drafts are kept as they are typed.
// Comments stay as threads (threads.js) the agent answers in with `diffr reply`;
// click one to reply, resolve or delete it. Done resolves them all and tells the agent.
// Keys: "diffr.submit", "diffr.ask", "diffr.clear", "diffr.scope" (next PR in the picker);
// in the send dialog "diffr.send" and "diffr.close".
// Props: { cwd: the repo (else the terminal focused when the pane opened), branch, pr,
//          base: the main ref (default origin/HEAD), palette (default "theme"), font_size }.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, Popover } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, writeTextFile, watchFolder, theme, settings, nextCommand, props, shared, setShared } from "herdr";
import { tokenize, languageOf } from "./highlight.js";
import { ask } from "./ask.js";
import { palette } from "./palette.js";
import { Dialog } from "./dialog.js";
import { stack } from "./stack.js";
import { splitDiff, clip } from "./diff.js";
import { fileLines, ROUND } from "./file.js";
import { FILE, parse, serialize, newId, isDraft, pending, draftReply, setDraft, addReply as addReplyTo, markSent, discard as dropDrafts } from "./threads.js";

// The repo: props.cwd, else the folder of the terminal that had focus when
// this pane first showed, kept (localStorage is per pane copy) so it does not
// follow focus afterwards; until a terminal is seen, the space's folder.
const LOCK = "diffr.lock";
function location() {
  const pin = props()?.cwd;
  if (typeof pin === "string" && pin) return { cwd: pin, on: null };
  const kept = localStorage.getItem(LOCK);
  if (kept) return JSON.parse(kept);
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  if (pane?.terminal && pane.cwd) { const at = { cwd: pane.cwd, on }; localStorage.setItem(LOCK, JSON.stringify(at)); return at; }
  return { cwd: space?.folder, on };
}
const key = () => JSON.stringify(location());
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const REPLY = "diffr.reply", NONE = "#00000000", SENT = "diffr.sent", MODE = "diffr.mode", BOX = "diffr.box", PRHEAD = "diffr.prhead";
// Worktree folders whose changes never touch a review (build output, dependencies).
const NOISE = /(^|\/)(node_modules|\.next|\.turbo|\.cache|dist|build|coverage|tmp|\.venv|__pycache__)(\/|$)/;
// Never take index.lock, start fsmonitor or rewrite the index from a background read.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "-c", "core.quotePath=false"];
const BIG = 400, FILE_H = 32;
const GENERATED = [/(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Gemfile\.lock|Cargo\.lock|poetry\.lock|go\.sum)$/, /\.lock$/, /\.snap$/, /\.min\.(js|css)$/, /(^|\/)__generated__\//, /\.generated\./];
const codeFont = () => (typeof settings().font === "string" && settings().font) || "JetBrains Mono";
const codeSize = () => Number(props()?.font_size) || Math.max(9, (Number(settings().font_size) || 14) - 1);
const rowOf = (size) => Math.round(size * 1.8);
const charOf = (size) => size * 0.62;

// A row's identity across reloads: its kind, number and text.
const desc = (r) => ({ kind: r.kind, number: r.number ?? null, text: r.text });
const descKey = (d) => `${d.kind}|${d.number}|${d.text}`;

// Numbers each diff line once and tokenizes it, so a frame only draws the rows on screen.
function diffRows(lines, lang) {
  let old = 0, next = 0, state = null, hunk = -1;
  return lines.map((line, i) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; state = null; hunk = i; return { kind: "@", text: line, hunk: i, spans: [{ text: line, cls: "" }] }; }
    const kind = line[0];
    let row;
    if (kind === "-") row = { kind, number: old++, text: line.slice(1) || " " };
    else if (kind === "+") row = { kind, number: next++, text: line.slice(1) || " " };
    else if (kind === " ") { old++; row = { kind, number: next++, text: line.slice(1) || " " }; }
    else row = { kind: "", text: line };
    row.hunk = hunk;
    const t = tokenize(row.text.replace(/\t/g, "    "), lang, state);
    row.spans = t.spans; state = t.state;
    return row;
  });
}

export default class Changes extends View {
  init(_props, cx) {
    // Opened as the send dialog (ask.js): this copy is the dialog, nothing else.
    if (props()?.dialog) { this.dialog = Object.create(Dialog.prototype); this.dialog.init(_props, cx); return; }
    this.files = []; this.diffs = new Map(); this.rows = []; this.index = new Map(); this.items = []; this.sizes = [];
    this.toggled = new Map(); this.generated = new Set(); this.diffWidth = 0; this.gutter = 30;
    this.threads = []; this.replies = new Map(); this.shown = new Map(); this.soon = 0; this.threadsFile = null; this.threadsText = undefined; this.composer = null; this.handle = cx.focus_handle();
    this.fontSize = codeSize(); this.row = rowOf(this.fontSize);
    this.mode = "stack"; this.info = null; this.ref = "HEAD"; this.tip = null; this.stackCache = {}; this.choosing = false; this.focus = null;
    this.note = TextareaState.new({ placeholder: "Leave a comment on these lines…", rows: 4 });
    this.note.set_auto_grow(4, 14);
    // Enter adds; shift-enter is the textarea's own newline, so its submit is ignored.
    this.note.on("submit", (e, cx) => { if (!e?.shift) this.addComment(cx); });
    // Typing redraws nothing (the list is every row); the box is kept so a reload doesn't lose it.
    // …except Add comment, which is only on with something to add.
    this.note.on("change", (_e, cx) => { const had = Boolean(this.noteText.trim()); this.noteText = this.note.value(); this.keepBox(); if (had !== Boolean(this.noteText.trim())) cx?.notify(); });
    this.noteText = "";
    this.refresh(cx);
    // Watched folders refresh on change; the timer catches what a watch can't see (another machine,
    // a linked worktree's threads) and otherwise only rereads the threads.
    cx.timer.every(10000, (cx) => { if (this.watched) this.reloadThreads(cx); else this.refresh(cx); });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "submit") this.submit(cx);
        else if (c === "clear") this.discard(cx);
        else if (c === "scope") this.cycleMode(cx);
        cx.notify();
      }
    });
  }

  // Refreshes for what can change the review: the worktree when it is what's shown (not
  // dependencies or build output), the branch and index, and the threads.
  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    cx.spawn(async (cx) => {
      try {
        while (this.watched === root) {
          const paths = await watchFolder(root);
          if (this.watched !== root) break;
          const what = this.relevance(root, paths);
          if (what === "diff") this.refreshSoon(cx);
          else if (what === "threads") this.reloadThreads(cx);
        }
      } catch { this.watched = null; }
    });
  }
  relevance(root, paths) {
    const fp = this.fileProp();
    if (fp) return paths.some((p) => p === fp.path || p === root) ? "diff" : null;
    let threads = false;
    for (const p of paths) {
      if (p === root) return "diff";
      const rel = p.startsWith(root + "/") ? p.slice(root.length + 1) : p;
      if (rel.startsWith(".git/diffr/")) threads = true;
      else if (rel.startsWith(".git/")) { if (/^\.git\/(HEAD|index|packed-refs|FETCH_HEAD|refs\/)/.test(rel)) return "diff"; }
      else if (!this.tip && !this.pr() && !NOISE.test(rel)) return "diff";
    }
    return threads ? "threads" : null;
  }
  // A file's threads and rounds live outside its folder.
  watchThreads(dir, cx) {
    if (this.watchedThreads === dir) return;
    this.watchedThreads = dir;
    cx.spawn(async (cx) => {
      try { while (this.watchedThreads === dir) { await watchFolder(dir); if (this.watchedThreads === dir) this.reloadThreads(cx); } }
      catch { this.watchedThreads = null; }
    });
  }
  // A burst of changes (a save, a checkout) is one refresh, a moment after it settles.
  refreshSoon(cx) {
    const n = ++this.soon;
    cx.timer.after(400, (cx) => { if (n === this.soon) this.refresh(cx); });
  }
  reloadThreads(cx) {
    cx.spawn(async (cx) => { const before = this.threadsText; await this.loadThreads(); if (this.threadsText !== before) { this.rebuild(); cx.notify(); } });
  }

  refresh(cx) {
    if (this.loading) { this.again = true; return; }
    this.again = false;
    const { cwd, on } = location(), context = key();
    if (context !== this.context) {
      this.context = context; this.root = null; this.files = []; this.diffs = new Map(); this.toggled = new Map(); this.threads = []; this.threadsFile = null; this.threadsText = undefined; this.composer = null;
      this.error = null; this.note_ = null; this.watched = null; this.watchedThreads = null; this.rebuild();
    }
    if (!cwd) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        if (this.fileProp()) { await this.loadFile(context, cx); return; }
        const top = await exec("git", [...READ, "rev-parse", "--show-toplevel"], { cwd, on });
        if (key() !== context) return;
        if (top.code !== 0) { this.root = null; this.files = []; this.error = "Not a git repository"; this.rebuild(); return; }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
        const status = await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
        if (status.code !== 0) throw new Error(status.stderr);
        const hasHead = (await git(["rev-parse", "--verify", "-q", "HEAD"])).code === 0;
        const pr = this.pr(), fixed = this.fixedBranch();
        // The branch whose stack is shown: props.branch, else the checkout.
        let focus = fixed;
        if (focus && (await git(["rev-parse", "--verify", "-q", `refs/heads/${focus}`])).code !== 0) focus = null;
        let info;
        if (pr) {
          // A GitHub PR fetched by the opener (`diffr --pr`): its head against where it left its base.
          if ((await git(["cat-file", "-e", `${pr.head}^{commit}`])).code !== 0) throw new Error(`PR #${pr.number} is not fetched here; run diffr --pr ${pr.number} again`);
          const known = async (ref) => ref && (await git(["rev-parse", "--verify", "-q", `${ref}^{commit}`])).code === 0;
          // The base commit GitHub compares against, else the base branch on origin, else locally.
          const main = (await known(pr.baseSha)) ? pr.baseSha : (await known(`origin/${pr.base}`)) ? `origin/${pr.base}` : pr.base;
          const mb = await git(["merge-base", main, pr.head]);
          info = { branch: pr.branch, main, tip: pr.head, stack: mb.code === 0 ? mb.stdout.trim() : null, layers: [] };
        } else info = hasHead ? await stack(git, props()?.base, this.stackCache, focus) : { branch: null, main: null, tip: null, stack: null, layers: [] };
        // The mode: "stack", or a layer's branch name (remembered per repo and branch); the top PR by default.
        const modeKey = `${on ?? ""}:${root}:${focus ?? ""}`;
        let mode = root === this.root && focus === this.focus ? this.mode : ((shared(MODE) ?? {})[modeKey] ?? null);
        if (info.layers.length < 2) mode = "stack";
        else if (mode !== "stack" && !info.layers.some((l) => l.name === mode)) mode = info.layers[0].name;
        const layer = mode === "stack" ? null : info.layers.find((l) => l.name === mode);
        // A branch that is not checked out is its tip against its base; the checkout is the working tree against it.
        const tip = layer ? layer.head : info.tip, ref = !hasHead ? null : layer ? layer.base : info.stack ?? tip ?? "HEAD", range = tip ? [ref, tip] : [ref];
        const stats = {}, changed = new Map();
        const results = hasHead ? [await git(["diff", ...range, "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const result of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
            stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        if (hasHead) {
          const names = await git(["diff", ...range, "--name-status", "-z", "--no-renames"]);
          if (names.code !== 0) throw new Error(names.stderr);
          const parts = names.stdout.split("\0");
          // With diff.autoRefreshIndex off, a touched but unchanged file is listed as M with no numstat line.
          for (let i = 0; i + 1 < parts.length && parts[i]; i += 2) { if (parts[i][0] !== "M" || stats[parts[i + 1]]) changed.set(parts[i + 1], parts[i][0]); }
        }
        if (!tip) for (const entry of status.stdout.split("\0").filter(Boolean)) {
          const xy = entry.slice(0, 2), path = entry.slice(3);
          if (xy === "??") changed.set(path, "?");
          else if (xy.includes("U") || xy === "AA" || xy === "DD") changed.set(path, "U");
          else if (!hasHead) changed.set(path, xy.includes("D") ? "D" : xy.includes("A") ? "A" : "M");
        }
        const files = [];
        for (const [path, s0] of [...changed.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 1000)) {
          const fresh = s0 === "?", s = fresh ? "A" : s0 === "D" || s0 === "A" || s0 === "U" ? s0 : "M";
          files.push({ path, status: s, fresh, ...(stats[path] ?? { add: 0, del: 0 }) });
        }
        // linguist-generated from .gitattributes, like GitHub and crit.
        const generated = new Set();
        if (files.length && files.length <= 300) {
          const attr = await git(["check-attr", "-z", "linguist-generated", "--", ...files.map((f) => f.path)]);
          const p = attr.code === 0 ? attr.stdout.split("\0") : [];
          for (let i = 0; i + 2 < p.length; i += 3) if (p[i + 2] === "set" || p[i + 2] === "true") generated.add(p[i]);
        }
        const all = hasHead ? await git(["diff", ...range, "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"]) : await git(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"]);
        if (all.code !== 0) throw new Error(all.stderr);
        const split = splitDiff(all.stdout);
        if (key() !== context) return;
        const swapped = root !== this.root || mode !== this.mode || focus !== this.focus;
        if (root !== this.root) { this.toggled = new Map(); this.diffs = new Map(); }
        this.root = root; this.on = on; this.hasHead = hasHead; this.mode = mode; this.info = info; this.ref = ref; this.tip = tip; this.focus = focus;
        this.threadsFile = common.code === 0 ? `${common.stdout.trim()}/diffr/${FILE}` : null; await this.loadThreads();
        this.files = files; this.generated = generated; this.limited = changed.size > 1000; this.error = null;
        for (const f of files) {
          let lines = split.get(f.path);
          if (f.fresh || (!hasHead && f.status === "A")) {
            if (!this.isOpen(f)) { lines = null; }
            else {
              const text = await readTextFile(`${root}/${f.path}`, { on }).catch(() => null);
              if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
              else if (text.includes("\0")) lines = ["Binary file · no text diff"];
              else { f.add = countLines(text); lines = clip([`@@ -0,0 +1,${f.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").map((l) => `+${l}`)]); }
            }
          }
          if (!lines) { if (!f.fresh) this.diffs.set(f.path, { lines: [f.binary ? "Binary file changed" : "No text diff available"], rows: null }); continue; }
          const old = this.diffs.get(f.path);
          if (!old || old.lines.length !== lines.length || old.lines.some((l, i) => l !== lines[i])) this.diffs.set(f.path, { lines, rows: null });
        }
        if (swapped) { this.composer = null; this.restoreBox(); }
        this.rebuild();
        this.watch(root, cx);
      } catch (e) { if (key() === context) this.error = String(e); }
      finally { this.loading = false; if (this.again) this.refresh(cx); cx.notify(); }
    });
  }

  // File mode: the whole file, against the copy from the last round (none on the first).
  async loadFile(context, cx) {
    const { path, state } = this.fileProp(), dir = path.replace(/\/[^/]*$/, "") || "/", name = path.slice(dir.length + 1);
    const text = await readTextFile(path).catch(() => null), snap = await readTextFile(`${state}/${ROUND}`).catch(() => null);
    if (key() !== context) return;
    if (text === null) throw new Error(`Can't read ${path}`);
    const diff = snap === null || snap === text ? null : (await exec("git", ["diff", "--no-index", "--no-color", "--no-ext-diff", "-U1000000", "--", `${state}/${ROUND}`, path], { cwd: dir })).stdout;
    const lines = text.includes("\0") ? ["Binary file · no text diff"] : clip(fileLines(text, diff));
    if (key() !== context) return;
    const swapped = dir !== this.root;
    this.root = dir; this.on = null; this.hasHead = true; this.mode = "stack"; this.tip = null; this.focus = null; this.ref = null;
    this.info = { branch: null, main: null, tip: null, stack: null, layers: [] };
    this.fileText = text; this.firstRound = snap === null;
    this.threadsFile = `${state}/${FILE}`; await this.loadThreads();
    this.files = [{ path: name, status: "M", fresh: false, add: lines.filter((l) => l[0] === "+").length, del: lines.filter((l) => l[0] === "-").length }];
    this.generated = new Set(); this.limited = false; this.error = null;
    const old = this.diffs.get(name);
    if (!old || old.lines.length !== lines.length || old.lines.some((l, i) => l !== lines[i])) this.diffs.set(name, { lines, rows: null });
    if (swapped) { this.composer = null; this.restoreBox(); }
    this.rebuild();
    this.watch(dir, cx); this.watchThreads(state, cx);
  }
  // Keeps the file as it was reviewed, so the next round shows what changed since.
  saveRound(text, cx) {
    const { state } = this.fileProp(), snap = `${state}/${ROUND}`;
    cx.spawn(async (cx) => {
      try { await exec("mkdir", ["-p", state]); await writeTextFile(snap, text, await readTextFile(snap).catch(() => null)); }
      catch (e) { this.note_ = `Couldn't keep this round: ${e}`; }
      this.refresh(cx); cx.notify();
    });
  }

  // Expanded unless the person chose, or it is generated, binary or large and has no open thread.
  isOpen(f) {
    if (this.toggled.has(f.path)) return this.toggled.get(f.path);
    return !this.collapsedByDefault(f) || this.scoped().some((t) => t.path === f.path && !t.resolved && !t.whole);
  }
  collapsedByDefault(f) {
    if (this.fileProp()) return null;
    if (this.generated.has(f.path) || GENERATED.some((r) => r.test(f.path))) return "generated";
    if (f.binary) return "binary";
    if (f.add + f.del > BIG) return "large";
    return null;
  }
  toggle(path, cx) {
    const f = this.files.find((x) => x.path === path);
    if (!f) return;
    const open = !this.isOpen(f);
    this.toggled.set(path, open);
    if (this.composer?.path === path && !open && !this.composer.whole) this.closeComposer(cx);
    if (open && f.fresh && !this.diffs.has(path)) { this.refresh(cx); }
    this.rebuild(); cx.notify();
  }
  setAll(open, cx) { for (const f of this.files) this.toggled.set(f.path, open); if (open) this.refresh(cx); this.rebuild(); cx.notify(); }

  // The PR from props, at its latest fetched head and base once refreshed (kept per pane).
  pr() {
    const p = props()?.pr;
    if (!(p && typeof p.head === "string" && p.number)) return null;
    const newer = JSON.parse(localStorage.getItem(`${PRHEAD}:${p.number}`) ?? "null");
    return newer ? { ...p, ...newer } : p;
  }
  // Fetches the PR's latest head (and, with gh, its base) and shows it.
  refreshPr(cx) {
    const pr = this.pr();
    if (!pr || !this.root || this.fetching) return;
    this.fetching = true; this.note_ = null; cx.notify();
    const git = (args) => exec("git", args, { cwd: this.root, on: this.on });
    cx.spawn(async (cx) => {
      try {
        const f = await git(["fetch", "-q", "origin", `pull/${pr.number}/head`]);
        if (f.code !== 0) throw new Error(f.stderr.trim() || "git fetch failed");
        const head = (await git(["rev-parse", "FETCH_HEAD"])).stdout.trim(), next = { head };
        const gh = await exec("gh", ["pr", "view", String(pr.number), "--json", "baseRefOid,title"], { cwd: this.root, on: this.on }).catch(() => null);
        if (gh?.code === 0) { const v = JSON.parse(gh.stdout); next.baseSha = v.baseRefOid; next.title = v.title; await git(["fetch", "-q", "origin", v.baseRefOid]); }
        localStorage.setItem(`${PRHEAD}:${pr.number}`, JSON.stringify(next));
        this.note_ = head === pr.head ? "Already up to date" : `Updated to ${head.slice(0, 7)}`;
        this.diffs = new Map(); this.refresh(cx);
      } catch (e) { this.note_ = `Couldn't refresh PR #${pr.number}: ${String(e.message ?? e).slice(0, 160)}`; }
      finally { this.fetching = false; cx.notify(); }
    });
  }
  fileProp() { const f = props()?.file; return f && typeof f.path === "string" && typeof f.state === "string" ? f : null; }
  fixedBranch() { const b = props()?.branch; return typeof b === "string" && b ? b : null; }
  // What threads belong to: the PR, the stacked PR's branch, or the whole stack of a branch.
  scopeKey() { const pr = this.pr(); return this.fileProp() ? "file" : pr ? `pr-${pr.number}` : this.mode === "stack" ? `stack:${this.info?.branch ?? ""}` : this.mode; }
  draftKey() { return `${this.on ?? ""}:${this.root}:${this.scopeKey()}`; }
  scoped() { const s = this.scopeKey(); return this.threads.filter((t) => t.scope === s); }
  thread(id) { return id ? this.threads.find((t) => t.id === id) ?? null : null; }
  async loadThreads() {
    if (!this.threadsFile) { this.threads = []; return; }
    const text = await readTextFile(this.threadsFile, { on: this.on }).catch(() => null);
    if (text !== this.threadsText) { this.threadsText = text; this.threads = parse(text).threads; }
  }
  // Changes the thread file: read, change, and write only if nobody (the agent's
  // `diffr reply`) wrote in between, else again.
  mutate(fn, cx) {
    const file = this.threadsFile;
    if (!file || this.on) { this.note_ = this.on ? "Threads aren't kept for another machine yet" : "No git folder to keep threads in"; cx.notify(); return; }
    cx.spawn(async (cx) => {
      for (let n = 0; n < 4; n++) {
        const text = await readTextFile(file).catch(() => null), data = parse(text);
        fn(data);
        const out = serialize(data);
        if (text === null) await exec("mkdir", ["-p", file.replace(/\/[^/]+$/, "")]);
        try { await writeTextFile(file, out, text); this.threadsText = out; this.threads = data.threads; this.note_ = null; this.rebuild(); cx.notify(); return; }
        catch (e) { console.log(`threads: write raced, again: ${e}`); }
      }
      this.note_ = "Couldn't save the threads; try again"; cx.notify();
    });
  }
  modes() { const l = this.info?.layers ?? []; return l.length > 1 ? [...l.map((x) => x.name), "stack"] : ["stack"]; }
  cycleMode(cx) { const m = this.modes(); this.setMode(m[(m.indexOf(this.mode) + 1) % m.length], cx); }
  layer() { return this.mode === "stack" ? null : (this.info?.layers ?? []).find((l) => l.name === this.mode) ?? null; }
  setMode(mode, cx) {
    this.choosing = false;
    if (!this.root || mode === this.mode || !this.modes().includes(mode)) { cx.notify(); return; }
    const all = { ...(shared(MODE) ?? {}) }; all[`${this.on ?? ""}:${this.root}:${this.focus ?? ""}`] = mode; setShared(MODE, all);
    this.mode = mode; this.composer = null; this.restoreBox();
    this.diffs = new Map(); this.rebuild(); this.refresh(cx); cx.notify();
  }

  scopeWords() {
    const i = this.info ?? {}, l = this.layer();
    const pr = this.pr(), fp = this.fileProp();
    if (fp) return `the file ${fp.path}, ${this.firstRound ? "first round (all of it, no changes marked)" : "all of it, with + and - marking what changed since my last round of comments"}`;
    if (pr) return `GitHub PR #${pr.number}${pr.title ? ` "${pr.title}"` : ""}${pr.url ? ` (${pr.url})` : ""}, branch ${pr.branch} at ${pr.head.slice(0, 7)} against ${i.main} (merge base ${(i.stack ?? "").slice(0, 7)}); not checked out here, line numbers are from the PR head`;
    if (!this.hasHead) return "uncommitted changes";
    const below = (l) => l.parent ? `${l.parent}, the PR it is stacked on` : i.main;
    if (l && !l.head) return `the changes on ${l.name} since ${below(l)} (merge base ${l.base.slice(0, 7)}), committed or not`;
    if (l) return `the stacked PR branch ${l.name} at ${l.head.slice(0, 7)} (not checked out here; line numbers are from that commit), since ${below(l)} (merge base ${l.base.slice(0, 7)})`;
    if (i.stack && i.tip) return `all changes on branch ${i.branch} at ${i.tip.slice(0, 7)} (not checked out here; line numbers are from that commit) since it left ${i.main} (merge base ${i.stack.slice(0, 7)})`;
    if (i.stack) return `all changes on ${i.branch} since it left ${i.main} (merge base ${i.stack.slice(0, 7)}), committed or not`;
    return "uncommitted changes";
  }

  // The list: General threads, then per file a header row, its whole-file and
  // outdated threads, and when open its diff rows with each thread under its
  // last line. Rows are numbered across files; `index` finds a row by file and identity.
  rebuild() {
    this.rows = []; this.index = new Map(); this.byText = new Map(); this.items = [];
    const live = this.composer?.thread ?? null, mine = this.scoped(), paths = new Set(this.files.map((f) => f.path));
    const card = (t, extra) => ({ key: `c:${t.id}`, kind: "comment", id: t.id, thread: t, live: t.id === live, whole: true, from: -1, to: -1, ...extra });
    // A new comment's box sits where its thread will: under its last line, or under the file header.
    const c = this.composer?.thread ? null : this.composer, box = { key: "composer", kind: "composer" };
    for (const t of mine) if (!isDraft(t) && !t.resolved) this.replyState(t);
    for (const t of mine) if (!t.path || !paths.has(t.path)) this.items.push(card(t, { gone: Boolean(t.path) }));
    let widest = 0, biggest = 0;
    for (const f of this.files) {
      this.items.push({ key: `f:${f.path}`, kind: "file", path: f.path, height: FILE_H });
      const here = mine.filter((t) => t.path === f.path);
      for (const t of here) if (t.whole) this.items.push(card(t));
      if (c?.whole && c.path === f.path) this.items.push(box);
      if (!this.isOpen(f)) continue;
      const d = this.diffs.get(f.path);
      if (!d) { this.items.push({ key: `n:${f.path}`, kind: "note", text: "Loading…", height: this.row }); continue; }
      if (!d.rows) d.rows = diffRows(d.lines, languageOf(f.path));
      const start = this.rows.length;
      for (const r of d.rows) {
        const i = this.rows.push({ ...r, path: f.path, hunk: r.hunk >= 0 ? r.hunk + start : -1 }) - 1;
        const k = `${f.path}|${descKey(desc(r))}`;
        if (!this.index.has(k)) this.index.set(k, i);
        const tk = `${f.path}|${r.kind}|${r.text}`;
        (this.byText.get(tk) ?? this.byText.set(tk, []).get(tk)).push(i);
        if (r.number > biggest) biggest = r.number;
        if (r.text.length > widest) widest = r.text.length;
      }
      // A thread whose lines changed since sits under the file header, marked outdated.
      const under = new Map();
      for (const t of here) {
        if (t.whole) continue;
        const from = this.at(f.path, t.from), to = this.at(f.path, t.to);
        if (from < 0 || to < 0 || to < from) { this.items.push(card(t, { outdated: true })); continue; }
        (under.get(to) ?? under.set(to, []).get(to)).push(card(t, { whole: false, from, to }));
      }
      const end = c && !c.whole && c.path === f.path ? this.at(f.path, c.to) : -1;
      if (end >= 0) (under.get(end) ?? under.set(end, []).get(end)).push(box);
      for (let i = start; i < this.rows.length; i++) { this.items.push({ key: `r:${i}`, kind: "row", i, height: this.row }); for (const c of under.get(i) ?? []) this.items.push(c); }
      this.items.push({ key: `g:${f.path}`, kind: "gap", height: 10 });
    }
    const ch = charOf(this.fontSize);
    this.gutter = Math.max(30, Math.ceil(String(biggest).length * ch + 10));
    this.diffWidth = Math.max(300, Math.ceil(widest * ch) + this.gutter + 52);
    this.sizes = this.items.map((it) => it.height);
  }

  // Inline text: ```fenced``` blocks as code blocks, `code` as code, the rest wrapping word by word.
  rich(text, t) {
    const out = [], fence = /```[^\n]*\n?([\s\S]*?)(?:```|$)/g;
    let at = 0;
    for (const m of text.matchAll(fence)) {
      if (m.index > at) out.push(this.prose(text.slice(at, m.index).replace(/^\n+|\n+$/g, ""), t));
      out.push(v_flex().w_full().px(10).py(8).rounded(6).bg(t.background).border_1().border_color(t.border).font_family(codeFont()).text_size(this.fontSize - 1).overflow_x_scroll()
        .children(m[1].replace(/\n$/, "").split("\n").map((l) => div().whitespace_nowrap().child(l.replace(/ /g, "\u00a0") || "\u00a0"))));
      at = m.index + m[0].length;
    }
    if (at < text.length || !out.length) out.push(this.prose(text.slice(at).replace(/^\n+/, ""), t));
    return v_flex().w_full().gap(6).children(out);
  }
  prose(text, t) {
    return v_flex().w_full().gap(2).children(text.split("\n").map((line) => {
      const parts = line.split("`");
      if (parts.length % 2 === 0) parts.push(parts.splice(-2).join("`"));
      const bits = parts.flatMap((p, i) => i % 2
        ? [div().px(4).rounded(4).bg(t.background).border_1().border_color(t.border).text_color(t.accent).child(p)]
        : (p.match(/\s+|\S+\s*/g) ?? []).map((w) => div().child(w.replace(/\s/g, "\u00a0"))));
      return h_flex().w_full().flex_wrap().items_center().children(bits.length ? bits : [div().child("\u00a0")]);
    }));
  }

  // A row by its identity; when edits above it moved its number, the nearest row with the same text.
  at(path, d) {
    if (!d) return -1;
    const exact = this.index.get(`${path}|${descKey(d)}`);
    if (exact !== undefined) return exact;
    // A line added in one round is plain context the next, and the other way round.
    const same = (k) => this.byText?.get(`${path}|${k}|${d.text}`) ?? [];
    const near = same(d.kind).length || d.kind === "-" ? same(d.kind) : same(d.kind === "+" ? " " : "+");
    return near.length ? near.reduce((a, b) => Math.abs(this.rows[b].number - d.number) < Math.abs(this.rows[a].number - d.number) ? b : a) : -1;
  }
  target() {
    if (!this.composer || this.composer.whole) return null;
    const from = this.at(this.composer.path, this.composer.from), to = this.at(this.composer.path, this.composer.to);
    return from < 0 || to < 0 ? null : { from: Math.min(from, to), to: Math.max(from, to) };
  }
  // The rows of one hunk, by the index of its @@ row.
  hunkRows(i) { return this.rows.map((_r, j) => j).filter((j) => j !== i && this.rows[j].hunk === i && this.rows[j].kind !== ""); }

  // Click on a diff row: open the comment box there, or widen it to a range in the same file.
  clickRow(i, cx) {
    const row = this.rows[i];
    if (!row || row.kind === "") return;
    let from = i, to = i;
    if (row.kind === "@") { const m = this.hunkRows(i); if (!m.length) return; from = m[0]; to = m[m.length - 1]; }
    const t = this.target();
    if (t && this.composer.path === row.path && !this.composer.thread && !this.noteText.trim()) {
      if (from >= t.from && to <= t.to) { this.closeComposer(cx); return; }
      from = Math.min(t.from, from); to = Math.max(t.to, to);
    }
    // A new comment being edited moves to the clicked lines; a submitted thread stays put.
    const was = this.thread(this.composer?.thread), keep = was && isDraft(was) && !this.composer.whole && this.composer.path === row.path ? was.id : null;
    this.composer = { path: row.path, from: desc(this.rows[from]), to: desc(this.rows[to]), thread: keep };
    this.openBox(cx);
  }
  openBox(cx) {
    this.rebuild(); this.note.focus();
    cx.timer.after(300, () => this.note.focus());
    cx.notify();
  }
  commentFile(path, cx) {
    if (this.composer?.whole && this.composer.path === path && !this.composer.thread && !this.noteText.trim()) { this.closeComposer(cx); return; }
    this.composer = { path, whole: true, thread: null };
    this.openBox(cx);
  }
  // Every open thread keeps a reply box; Add comment (or Enter) puts the reply in the thread,
  // unsent until Submit comment. What is typed but not added is kept across reloads.
  replyState(th) {
    let s = this.replies.get(th.id);
    if (!s) {
      const kept = `${REPLY}:${th.id}`;
      s = TextareaState.new({ placeholder: "Reply…", rows: 1 });
      s.set_auto_grow(1, 8);
      s.set_value(localStorage.getItem(kept) ?? "");
      s.on("submit", (e, cx) => { if (!e?.shift) this.addReply(th.id, cx); });
      s.on("change", (_e, cx) => {
        const text = s.value(), has = Boolean(text.trim());
        if (has) localStorage.setItem(kept, text); else localStorage.removeItem(kept);
        if (has !== (this.shown.get(th.id) ?? false)) cx?.notify();
      });
      this.replies.set(th.id, s);
    }
    return s;
  }
  addReply(id, cx) {
    const s = this.replies.get(id), text = s?.value().trim() ?? "";
    if (!text || !this.thread(id)) return;
    this.mutate((d) => { const th = d.threads.find((x) => x.id === id); if (th) addReplyTo(th, text); }, cx);
    s.set_value(""); localStorage.removeItem(`${REPLY}:${id}`); cx.notify();
  }
  // A new comment's box, to edit it before it is sent.
  openThread(id, cx) {
    const t = this.thread(id);
    if (!t || this.composer?.thread === id) return;
    this.composer = { path: t.path, whole: Boolean(t.whole || !t.path), from: t.from, to: t.to, thread: id };
    const d = isDraft(t) ? t.messages[0] : draftReply(t);
    this.note.set_value(d?.text ?? ""); this.noteText = d?.text ?? "";
    this.openBox(cx);
  }
  closeComposer(cx) { this.composer = null; this.note.set_value(""); this.noteText = ""; localStorage.removeItem(BOX); this.rebuild(); this.handle.focus(); cx.notify(); }

  // Drops the drafts: new comments and unsent replies.
  discard(cx) { const s = this.scopeKey(); this.mutate((d) => dropDrafts(d, s), cx); for (const st of this.replies.values()) st.set_value(""); cx.notify(); }
  // The open comment box and its text, kept until it is added or cancelled.
  keepBox() {
    if (this.composer && !this.composer.thread && this.noteText.trim()) localStorage.setItem(BOX, JSON.stringify({ scope: this.draftKey(), composer: this.composer, text: this.noteText }));
    else localStorage.removeItem(BOX);
  }
  restoreBox() {
    const box = JSON.parse(localStorage.getItem(BOX) ?? "null");
    if (!box || box.scope !== this.draftKey() || this.composer) return;
    this.composer = box.composer; this.note.set_value(box.text); this.noteText = box.text;
  }

  addComment(cx) {
    const text = this.note.value().trim(), c = this.composer;
    if (!c) return;
    const t = this.target();
    const anchor = t ? { from: desc(this.rows[t.from]), to: desc(this.rows[t.to]), quote: this.quote(this.rows.slice(t.from, Math.min(t.to, t.from + 60) + 1)) } : {};
    if (c.thread) {
      this.mutate((d) => {
        const th = d.threads.find((x) => x.id === c.thread);
        if (!th) return;
        if (isDraft(th)) Object.assign(th, anchor);
        setDraft(th, text);
        if (!th.messages.length) d.threads = d.threads.filter((x) => x !== th);
      }, cx);
    } else if (text) {
      const th = { id: newId(), scope: this.scopeKey(), path: c.path, ...(c.whole ? { whole: true } : { from: c.from, to: c.to, ...anchor }), resolved: false, messages: [{ who: "you", text, at: Date.now(), pending: true }] };
      this.mutate((d) => { d.threads.push(th); }, cx);
    }
    this.closeComposer(cx);
  }
  deleteThread(id, cx) {
    this.mutate((d) => { d.threads = d.threads.filter((x) => x.id !== id); }, cx);
    this.replies.delete(id);
    if (this.composer?.thread === id) this.closeComposer(cx);
  }
  // Resolve or reopen; a reply being typed is added first.
  resolveThread(id, cx) {
    const s = this.replies.get(id), text = s?.value().trim() ?? "";
    this.mutate((d) => { const th = d.threads.find((x) => x.id === id); if (th) { addReplyTo(th, text); th.resolved = !th.resolved; } }, cx);
    if (text) { s.set_value(""); localStorage.removeItem(`${REPLY}:${id}`); }
  }

  quote(rows) { return rows.map((r) => r.kind === "@" ? r.text : `${r.number === undefined ? "" : String(r.number).padStart(5)} ${r.kind || " "} ${r.text}`).join("\n"); }
  span(rows) {
    const nums = rows.filter((r) => r.number !== undefined && r.kind !== "-").map((r) => r.number), olds = rows.filter((r) => r.kind === "-").map((r) => r.number);
    const range = (a) => a.length > 1 ? `lines ${Math.min(...a)}-${Math.max(...a)}` : `line ${a[0]}`;
    return nums.length ? range(nums) : olds.length ? `removed ${range(olds)}` : "";
  }
  where(path) { return `${this.root}/${path}${this.on ? ` (on ${this.on})` : ""}`; }
  describe(path) {
    const f = this.files.find((f) => f.path === path);
    if (!f) return "no longer changed";
    const what = f.status === "A" ? "added" : f.status === "D" ? "deleted" : f.status === "U" ? "conflict" : "modified";
    return f.binary ? `${what}, binary` : f.add || f.del ? `${what}, +${f.add} −${f.del}` : what;
  }
  fileList() { return this.files.slice(0, 60).map((f) => `- ${f.status} ${f.path} (+${f.add} −${f.del})`).join("\n") + (this.files.length > 60 ? `\n- … ${this.files.length - 60} more` : ""); }

  askAbout(indexes, cx) {
    const rows = indexes.sort((a, b) => a - b).map((i) => this.rows[i]).filter(Boolean).slice(0, 400);
    if (!rows.length) return;
    const path = rows[0].path, span = this.span(rows), title = `${path}${span ? `:${span.replace(/^(removed )?lines? /, "")}` : ""}`;
    const head = `In ${this.where(path)}, ${span || "these lines"} of the diff (${this.scopeWords()}; new-file line numbers; - lines are removed):`;
    cx.spawn(async (cx) => { try { await ask({ title, context: `${head}\n${this.quote(rows)}` }); } catch (e) { this.note_ = `Ask failed: ${e}`; } cx.notify(); });
  }
  // One thread for the agent: where, its lines, what was said, and the new text.
  formatThread(th) {
    const draft = isDraft(th), tag = `(thread ${th.id}${draft ? "" : ", reply"})`;
    const said = th.messages.filter((m) => !m.pending), text = pending(th).map((m) => m.text).join("\n\n");
    let head, body = null;
    if (!th.path) head = `### General ${tag}`;
    else if (th.whole) head = `### ${th.path}, whole file (${this.describe(th.path)}) ${tag}`;
    else {
      const from = this.at(th.path, th.from), to = this.at(th.path, th.to);
      body = from >= 0 && to >= from ? this.quote(this.rows.slice(from, to + 1)) : th.quote ?? `${String(th.from.number).padStart(5)} ${th.from.kind} ${th.from.text}`;
      head = `### ${th.path}, ${th.from.number === th.to.number ? `line ${th.from.number}` : `lines ${th.from.number}-${th.to.number}`} ${tag}`;
    }
    if (!th.path && draft) return `${head}\n\n${text}`;
    const earlier = said.length ? `\n\nEarlier in this thread:\n${said.map((m) => `${m.who === "you" ? "Me" : m.who}: ${m.text}`).join("\n")}` : "";
    return `${head}${body ? `\n${body}` : ""}${earlier}\n\n${draft ? "Comment" : "Reply"}: ${text}`;
  }

  // Every new comment and reply as one review message.
  // `done`: also resolve every thread and tell the agent the review is finished.
  submit(cx, done = false) {
    const scope = this.scopeKey(), mine = this.scoped();
    const order = (a, b) => (a.path ?? "").localeCompare(b.path ?? "") || (a.from?.number ?? -1) - (b.from?.number ?? -1);
    const list = mine.filter((th) => pending(th).length).sort(order);
    if ((!list.length && !done) || !this.root) return;
    const fresh = list.filter(isDraft).length, replies = list.length - fresh;
    const counts = [fresh && `${fresh} new comment${fresh > 1 ? "s" : ""}`, replies && `${replies} repl${replies > 1 ? "ies" : "y"} in existing threads`].filter(Boolean).join(", ");
    const open = mine.filter((th) => !th.resolved).length;
    const fp = this.fileProp(), where = fp ? fp.path : `${this.root}${this.on ? ` (on ${this.on})` : ""}`;
    const how = `Answer here as usual, and also in each thread: \`diffr reply <thread> "<answer>"\`. Don't resolve threads; I resolve or delete them. Line numbers are new-file numbers; "-" lines are removed.${fp ? " Edit the file to address the comments; I'll see your changes marked in the next round." : ""}`;
    const head = done
      ? `Review submitted: I'm done and satisfied with ${where}, ${this.scopeWords()}. ${open} open thread${open === 1 ? "" : "s"} marked resolved.${list.length ? ` Last notes: ${counts}. ${how}` : ""}`
      : `${fp ? "Review" : "Code review"} of ${where}: ${this.scopeWords()}. ${counts}. ${how}`;
    const context = [head, ...list.map((th) => this.formatThread(th))].join("\n\n");
    this.outgoing = { sent: list.map((th) => ({ id: th.id, count: th.messages.length })), done, scope, round: fp ? this.fileText : null };
    this.submitting = Date.now();
    cx.spawn(async (cx) => {
      try { const r = await ask({ title: done ? "Review submitted" : `Review · ${list.length}`, context, sent: SENT }); if (r === "sent") this.afterSend(cx); else if (r === "none") this.submitting = this.outgoing = null; }
      catch (e) { this.note_ = `Submit failed: ${e}`; this.submitting = this.outgoing = null; }
      cx.notify();
    });
  }
  // The review went out: drafts become sent, Done resolves the rest.
  afterSend(cx) {
    const o = this.outgoing;
    this.submitting = this.outgoing = null;
    if (!o) return;
    this.mutate((d) => {
      markSent(d, o.sent);
      if (o.done) for (const th of d.threads) if (th.scope === o.scope) th.resolved = true;
    }, cx);
    for (const x of o.sent) this.replies.get(x.id)?.set_value("");
    if (o.round !== null && this.fileProp()) this.saveRound(o.round, cx);
  }

  // The comment box, inline where the thread is: a textarea, then Add / Cancel for a
  // new comment, Save / Cancel / Delete for one not sent yet, Add comment / Resolve / Delete for a thread.
  composerEl(t, th) {
    const sent = th && !isDraft(th), state = sent ? this.replyState(th) : this.note, id = th?.id ?? "new";
    const button = (key, label, on, action, tip) => div().id(`${key}-${id}`).h(26).px(10).flex().items_center().rounded(6).bg(on ? t.solid : t.raised).text_color(on ? t.solid_foreground : t.dim).text_size(11).font_medium().when(on, (e) => e.cursor_pointer().hover((s) => s.opacity(0.88)).on_click(action)).tooltip(tip).child(label);
    const link = (key, label, color, action, tip) => div().id(`${key}-${id}`).h(26).px(7).flex().items_center().rounded(6).text_size(11).text_color(color).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(action).tooltip(tip).child(label);
    const typed = Boolean(state.value().trim());
    if (sent) this.shown.set(th.id, typed);
    return v_flex().w_full().gap(8)
      .child(div().w_full().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Textarea.new(state).w_full().px(8).py(6).rounded(8).border_1().border_color(sent ? t.input : t.accent).bg(t.background).text_size(12).text_color(t.foreground)))
      .child(h_flex().items_center().gap(6)
        .when(!sent, (e) => e.child(button("comment-add", th ? "Save" : "Add comment", Boolean(th) || typed, (_e, cx) => this.addComment(cx), "Enter · comments go out with Submit comment"))
          .child(link("comment-cancel", "Cancel", t.dim, (_e, cx) => this.closeComposer(cx), "Esc")))
        .when(Boolean(sent), (e) => e.child(button("reply-add", "Add comment", typed, (_e, cx) => this.addReply(th.id, cx), "Enter · replies go out with Submit comment")))
        .child(div().flex_1())
        .when(Boolean(sent), (e) => e.child(link("resolve", "Resolve", t.accent, (_e, cx) => this.resolveThread(th.id, cx), "Mark this thread done; it folds to one line")))
        .when(Boolean(th), (e) => e.child(link("delete", "Delete", t.ansi1, (_e, cx) => this.deleteThread(th.id, cx), sent ? "Remove this thread for good" : "Remove this comment"))));
  }
  indentOf(spans) { return (/^ */.exec(spans[0]?.text ?? "")[0].length) * this.fontSize * 0.6; }
  spanOf(it) {
    const th = it.thread;
    if (th && !th.path) return "General";
    if (it.gone) return "file no longer changed";
    if (it.outdated) return "outdated";
    if (it.whole) return "whole file";
    return it.from === it.to ? `line ${this.rows[it.from].number}` : `lines ${this.rows[it.from].number}–${this.rows[it.to].number}`;
  }

  fileRow(it, t, perFile) {
    const f = this.files.find((x) => x.path === it.path);
    if (!f) return div().h(it.height);
    const parts = f.path.split("/"), name = parts.pop(), k = perFile[f.path], open = this.isOpen(f), why = !open ? this.collapsedByDefault(f) : null;
    return h_flex().id(it.key).on_click((_e, cx) => this.toggle(f.path, cx)).on_mouse_down("right", (_e, cx) => this.commentFile(f.path, cx)).w_full().h(it.height).flex_none().px(10).gap(8).items_center().cursor_pointer().bg(t.raised).border_t(1).border_b(1).border_color(t.border).hover((s) => s.bg(t.hover))
      .child(div().w(12).text_size(11).text_color(t.dim).child(open ? "▾" : "▸"))
      .child(div().w(12).text_size(11).text_color(f.status === "A" ? t.ansi2 : f.status === "D" || f.status === "U" ? t.ansi1 : t.blocked).child(f.status))
      .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().flex_none().font_semibold().child(name)))
      .when(Boolean(why) && !this.toggled.has(f.path), (e) => e.child(div().px(6).h(18).flex().items_center().rounded(4).bg(t.surface).text_size(10).text_color(t.dim).child(why)))
      // Open threads and drafts; right-click the row to comment on the whole file.
      .when(Boolean(k), (e) => e.child(h_flex().h(18).px(5).gap(3).items_center().rounded(4).bg(t.accent + "33").text_size(10).text_color(t.foreground).child(String(k)).child(svg("mods/diffr/comment.svg").size(10))))
      .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`))).when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`)));
  }

  item(it, t, colors, target, commented, perFile) {
    if (it.kind === "file") return this.fileRow(it, t, perFile);
    if (it.kind === "gap") return div().w_full().h(it.height);
    if (it.kind === "note") return div().w_full().h(it.height).px(42).flex().items_center().text_color(t.dim).child(it.text);
    const indent = (inner) => div().w_full().flex_none().pl(this.gutter + 18).pr(12).py(8).child(inner);
    if (it.kind === "composer") {
      const target = this.target(), where = this.composer.whole ? "whole file" : target ? (target.from === target.to ? `line ${this.rows[target.from].number ?? ""}` : `lines ${this.rows[target.from].number}–${this.rows[target.to].number}`) : "";
      return indent(v_flex().w_full().p(10).gap(8).rounded(8).border_1().border_color(t.accent + "88").bg(t.surface)
        .child(div().text_size(10).text_color(t.dim).child(`New comment · ${where}`)).child(this.composerEl(t, null)));
    }
    if (it.kind === "comment") {
      // Like the chat: what you wrote is a highlighted block, the agent's answers are plain text.
      const th = it.thread, draft = isDraft(th), live = it.live, span = this.spanOf(it), open = (_e, cx) => this.openThread(th.id, cx);
      if (th.resolved) return indent(h_flex().id(it.key).on_click((_e, cx) => this.resolveThread(th.id, cx)).tooltip("Reopen this thread").w_full().h(30).px(10).gap(6).items_center().cursor_pointer().rounded(8).border_1().border_color(t.border).bg(t.surface).text_size(11).text_color(t.dim).hover((s) => s.bg(t.hover))
        .child(svg("mods/diffr/check.svg").size(11).text_color(t.ansi2)).child(div().flex_none().child(`Resolved · ${span}`)).child(div().min_w(0).truncate().child(th.messages[0]?.text ?? "")));
      // A new comment's text is in the box while it is edited; added replies show in the thread.
      const hidden = draft && live ? th.messages.length : 0, shown = th.messages.slice(0, th.messages.length - hidden);
      const status = draft ? (live ? " · editing" : " · draft · click to edit") : "";
      const say = (m) => m.who === "you"
        ? v_flex().w_full().gap(3).px(10).py(7).rounded(6).bg(t.raised).text_size(12).child(this.rich(m.text, t)).when(Boolean(m.pending), (e) => e.child(div().text_size(10).text_color(t.dim).child("draft · not sent yet")))
        : h_flex().w_full().gap(8).items_start().px(2).text_size(12).child(div().flex_none().text_color(t.foreground).child("•")).child(div().flex_1().min_w(0).child(this.rich(m.text, t)));
      return indent(v_flex().id(it.key).w_full().p(10).gap(8).rounded(8).border_1().border_color(live ? t.accent + "88" : t.border).bg(t.surface)
        .when(draft && !live, (e) => e.cursor_pointer().on_click(open))
        .child(div().text_size(10).text_color(it.outdated || it.gone ? t.blocked : t.dim).child(`${draft ? "Comment" : "Thread"} · ${span}${status}`))
        .children(shown.map(say))
        .when(live || !draft, (e) => e.child(this.composerEl(t, th))));
    }
    const { kind, number, spans } = this.rows[it.i], i = it.i;
    const on = target && i >= target.from && i <= target.to, mark = commented.has(i);
    const ask = (_e, cx) => { if (kind) this.askAbout(kind === "@" ? this.hunkRows(i) : [i], cx); };
    if (kind === "@") {
      return h_flex().id(it.key).on_click((_e, cx) => this.clickRow(i, cx)).on_mouse_down("right", ask).font_family(codeFont()).text_size(this.fontSize).w_full().h(this.row).flex_none().items_center().cursor_pointer().bg(t.surface).border_l(2).border_color(on ? t.accent : NONE)
        .child(div().w(this.gutter + 16).flex_none()).child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(spans[0].text));
    }
    const tint = kind === "+" ? colors.added : kind === "-" ? colors.removed : null;
    return h_flex().id(it.key).on_click((_e, cx) => this.clickRow(i, cx)).on_mouse_down("right", ask).font_family(codeFont()).text_size(this.fontSize).line_height(`${this.row}px`).w_full().min_h(this.row).items_stretch().flex_none().cursor_pointer().border_l(2).border_color(on ? t.accent : mark ? t.accent + "66" : NONE)
      .when(Boolean(tint), (e) => e.bg(tint + (on ? "5c" : "30")))
      .when(!tint && on, (e) => e.bg(t.selected))
      .child(div().w(this.gutter).flex_none().text_right().pr(4).when(Boolean(tint), (e) => e.bg(tint + "26")).text_color(on ? t.foreground : tint ? t.foreground + "cc" : t.dim).child(number === undefined ? "" : String(number)))
      .child(div().w(16).flex_none().text_center().font_bold().text_color(tint ?? NONE).child(kind === "+" ? "+" : kind === "-" ? "−" : " "))
      // Long lines wrap at token boundaries (a token too long for a line wraps inside),
      // continuing under the line's own indentation.
      .child(h_flex().flex_1().min_w(0).flex_wrap().items_start().pl(this.indentOf(spans)).children(spans.flatMap((s, n) => {
        const text = n === 0 ? s.text.replace(/^ +/, "") : s.text;
        return text ? [div().min_w(0).child(text).when(Boolean(s.cls), (e) => e.text_color(colors[s.cls] ?? t.foreground))] : [];
      })));
  }

  // The picker: a select-looking box with what is shown; for a stack, a Popover
  // lists each PR (top first, each against the one below) and the whole stack.
  scopeBar(t) {
    const i = this.info ?? {}, l = this.layer(), layers = i.layers ?? [], pr = this.pr();
    const short = (name) => (name ?? "").replace(/^[^/]+\//, "");
    const off = this.tip ? "not checked out" : null;
    const fp = this.fileProp();
    const label = fp ? `${fp.path.replace(/^.*\//, "")} · ${this.firstRound ? "first round" : "changes since last round"}` : pr ? `PR #${pr.number} · ${pr.title ?? short(pr.branch)}` : l ? `${short(l.name)} vs ${short(l.parent ?? i.main)}` : i.stack ? `${short(i.branch)} vs ${i.main}` : "Uncommitted";
    const opens = !pr && layers.length > 1;
    const box = h_flex().id("scope-box").h(24).px(8).gap(6).items_center().rounded(6).border_1().border_color(this.choosing ? t.accent : t.border).bg(t.raised).max_w(420).min_w(0)
      .when(opens, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
      .child(div().min_w(0).truncate().text_size(11).child(label))
      .when(Boolean(off) && !pr, (e) => e.child(div().flex_none().text_size(10).text_color(t.dim).child(off)))
      .when(opens, (e) => e.child(svg("mods/diffr/chevron-down.svg").size(11).text_color(t.dim)));
    if (!opens) return box;
    const row = (id, picked, title, detail, action) => h_flex().id(id).px(10).py(7).gap(10).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(action)
      .child(v_flex().flex_1().min_w(0).gap(2).child(div().text_size(12).truncate().child(title)).child(div().text_size(11).text_color(t.dim).truncate().child(detail)))
      .child(picked ? svg("mods/diffr/check.svg").size(12).text_color(t.accent) : div().w(12));
    const heading = (text) => div().px(10).pt(6).pb(2).text_size(10).text_color(t.dim).child(text);
    const where = (x) => x.head ? `at ${x.head.slice(0, 7)}, committed only` : "this checkout, with uncommitted";
    return Popover.new("stack").open(this.choosing).on_open_change((open, cx) => { this.choosing = open; cx.notify(); })
      .trigger(box)
      .content(v_flex().mt(4).min_w(320).max_w(520).max_h(520).overflow_y_scrollbar().p(6).gap(2).rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md()
        .child(heading(`Stack · ${layers.length} PRs`))
        .children(layers.map((x, n) => row(`layer-${n}`, x.name === this.mode, short(x.name), `vs ${short(x.parent ?? i.main)} · ${where(x)}`, (_e, cx) => this.setMode(x.name, cx))))
        .child(row("layer-stack", this.mode === "stack", "Whole stack", `vs ${i.main} · ${this.tip ? `at ${this.tip.slice(0, 7)}, committed only` : "this checkout, with uncommitted"}`, (_e, cx) => this.setMode("stack", cx))));
  }

  // Nothing to review: says so, then how to open diffr on something (as `diffr --help`), centered.
  emptyState(t, title) {
    const center = () => v_flex().absolute().inset_0().items_center().justify_center().p(14).text_color(t.dim);
    if (this.loading && !this.root) return center().child(title);
    const what = this.error ? "This pane isn't on a git repo." : this.root ? `Nothing to review on ${this.info?.branch ?? "this checkout"}${this.info?.stack ? ` vs ${this.info.main}` : ""}.` : "This pane has no folder yet.";
    const group = (name, rows) => v_flex().gap(4)
      .child(div().text_size(11).font_medium().text_color(t.foreground).child(name))
      .children(rows.map(([cmd, detail]) => h_flex().gap(12).items_start()
        .child(div().w(190).flex_none().font_family(codeFont()).text_size(12).text_color(t.foreground).child(cmd))
        .child(div().max_w(320).whitespace_normal().text_size(11).child(detail))));
    return center().gap(14)
      .child(v_flex().items_center().gap(4).child(div().text_color(t.foreground).font_medium().child(what))
        .child(div().text_size(11).child("Ask your agent (/diffr <what>), or run diffr in a Herdr terminal:")))
      .child(v_flex().gap(12)
        .child(group("Plans and docs", [["diffr <file>", "the whole file; each round marks what changed since your last submit"]]))
        .child(group("Code", [
          ["diffr", "the current branch (and its stack) vs main, uncommitted included"],
          ["diffr --uncommitted", "only what isn't committed yet"],
          ["diffr <branch>", "a branch, in whichever repo has it"],
          ["diffr <repo>", "a repo by folder name or path"],
          ["diffr <pr url>", "a GitHub PR, fetched, not checked out"],
        ]))
        .child(group("Options", [["--keep", "leave the previous diffr open; by default a new one replaces it"], ["diffr --help", "every option"]])))
      .child(div().text_size(11).child("Comments you submit go to the agent in this tab."));
  }

  render(cx) {
    if (this.dialog) return this.dialog.render(cx);
    if (key() !== this.context) this.refresh(cx);
    const size = codeSize();
    if (size !== this.fontSize) { this.fontSize = size; this.row = rowOf(size); this.rebuild(); }
    const sentAt = shared(SENT);
    if (this.submitting && typeof sentAt === "number" && sentAt >= this.submitting) { this.submitting = null; cx.timer.after(1, (cx) => this.afterSend(cx)); }
    const t = theme(), colors = palette(props()?.palette ?? "theme", t), add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const mine = this.scoped(), target = this.target(), n = mine.filter((th) => pending(th).length).length;
    const open = mine.filter((th) => !th.resolved && !isDraft(th)).length, resolved = mine.filter((th) => th.resolved).length;
    const commented = new Set();
    for (const it of this.items) if (it.kind === "comment") for (let j = it.from; j <= it.to; j++) commented.add(j);
    const perFile = {};
    for (const th of mine) if (th.path && !th.resolved) perFile[th.path] = (perFile[th.path] ?? 0) + 1;
    const allOpen = this.files.length > 0 && this.files.every((f) => this.isOpen(f));
    const button = (id, label, primary, enabled, action, tip) => div().id(id).h(26).px(10).flex().items_center().rounded(6).bg(primary && enabled ? t.solid : t.raised).text_color(primary && enabled ? t.solid_foreground : enabled ? t.foreground : t.dim).text_size(12).font_medium().when(enabled, (e) => e.cursor_pointer().hover((s) => s.opacity(0.88)).on_click(action)).tooltip(tip).child(label);
    const link = (id, label, action) => div().id(id).h(24).px(8).flex().items_center().rounded(6).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(label);
    const empty = this.error || (this.loading && !this.root ? "Loading changes…" : this.root ? "No changes" : "No folder");
    return v_flex().id("diffr").size_full().min_h(0).relative().overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_size_change((size, cx) => { const w = this.size?.width; this.size = size; if (w !== size.width) { this.rebuild(); cx.notify(); } })
      .on_key_down((e, cx) => {
        const mod = e.modifiers?.platform || e.modifiers?.control;
        if (e.key === "escape" && this.composer) { this.closeComposer(cx); cx.stop_propagation(); }
        else if (e.key === "enter" && mod && this.composer) { this.addComment(cx); cx.stop_propagation(); }
      })
      // Header: what is shown and what it is compared against, totals.
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(this.scopeBar(t))
        .when(Boolean(this.pr()?.url), (e) => e.child(link("pr-link", "Open on GitHub ↗", (_e, cx) => cx.open_url(this.pr().url)))
          .child(link("pr-review", "Review on GitHub ↗", (_e, cx) => cx.open_url(`${this.pr().url.replace(/\/$/, "")}/files`))))
        .when(Boolean(this.pr()), (e) => e.child(link("pr-refresh", this.fetching ? "Refreshing…" : "Refresh", (_e, cx) => this.refreshPr(cx))))
        .child(div().flex_1())
        .when(open + resolved > 0, (e) => e.child(div().text_size(11).text_color(t.muted).child(`${open} open · ${resolved} resolved`)))
        .child(div().text_size(11).text_color(t.muted).child(`${this.files.length} file${this.files.length === 1 ? "" : "s"}`))
        .child(div().text_size(11).text_color(t.ansi2).child(`+${add}`)).child(div().text_size(11).text_color(t.ansi1).child(`−${del}`))
        .when(this.files.length > 0, (e) => e.child(link("toggle-all", allOpen ? "Collapse all" : "Expand all", (_e, cx) => this.setAll(!allOpen, cx)))))
      // The review's actions; comments are written inline, questions about the whole change go to the chat beside.
      .child(h_flex().flex_none().px(14).py(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(this.files.length ? "Click a line to comment · right-click a line to ask, a file to comment on it" : ""))
        .when(n > 0, (e) => e.child(link("review-discard", "Discard", (_e, cx) => this.discard(cx))))
        .child(button("review-done", "Done", false, Boolean(this.root), (_e, cx) => this.submit(cx, true), "Finish the review: resolve every thread and tell the agent you're done (sends any unsent comments too)"))
        .child(button("review-submit", n > 1 ? `Submit comments · ${n}` : n ? "Submit comment · 1" : "Submit comment", true, n > 0, (_e, cx) => this.submit(cx), "Send every new comment and reply (⌘Enter)")))
      .when(Boolean(this.error) && this.files.length > 0, (e) => e.child(div().px(14).py(4).text_size(11).text_color(t.ansi1).child(String(this.error))))
      .when(Boolean(this.note_), (e) => e.child(div().px(14).py(4).text_size(11).text_color(t.ansi1).child(this.note_)))
      .when(this.limited, (e) => e.child(div().px(14).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      // Files: one list, each file a row that expands to its diff.
      .child(h_flex().flex_1().min_h(0).items_stretch()
        .child(v_flex().flex_1().min_w(0).min_h(0).relative()
          .when(!this.files.length, (e) => e.child(this.emptyState(t, empty)))
          .child(v_flex().id("diffr-diff").flex_1().min_h(0).w_full().overflow_y_scrollbar()
            .child(v_flex().w_full().children(this.items.map((it) => this.item(it, t, colors, target, commented, perFile)))))
));
  }
}
