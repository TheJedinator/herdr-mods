import { exec } from "herdr";

// Shared helpers: git, the gh CLI, PR refs and diff parsing.

// Reads that write nothing under .git, so a folder watch doesn't loop.
export const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

export const slug = (s) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
export const msg = (e) => String(e?.message ?? e);

export const ago = (t) => {
  const s = (Date.now() - t) / 1000;
  return !t ? "" : s < 3600 ? `${Math.max(1, Math.round(s / 60))}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

// "+12 −3 · 4 files · opened 3d · updated 2h" for a listed PR (older snapshots lack the numbers).
export const prMeta = (r) => [
  r.add != null && `+${r.add} −${r.del} · ${r.files} file${r.files === 1 ? "" : "s"}`,
  r.created && `opened ${ago(r.created)}`, r.updated && `updated ${ago(r.updated)}`,
].filter(Boolean).join(" · ");

export async function git(cwd, args, on = null) {
  const r = await exec("git", args, { cwd, on, timeout: 120000 });
  return { ok: r.code === 0, out: r.stdout.trim(), err: (r.stderr || r.stdout).trim() };
}

export async function gitOrThrow(cwd, args, on = null) {
  const r = await git(cwd, args, on);
  if (!r.ok) throw new Error(`git ${args[0]}: ${r.err}`);
  return r.out;
}

// git@host:owner/repo.git and https://host/owner/repo(.git) -> { host, repo, ssh }.
export function parseRemote(url) {
  const scp = /^[\w.-]+@([^:/]+):(.+?)(?:\.git)?\/?$/.exec(url ?? "");
  if (scp) return { host: scp[1], repo: scp[2], ssh: true };
  const m = /^([\w+]+):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/.exec(url ?? "");
  return m ? { host: m[2], repo: m[3], ssh: /ssh/.test(m[1]) } : null;
}

// An SSH remote can name a ~/.ssh/config alias (git@gh-work:owner/repo), which gh doesn't
// know: it needs the HostName the alias stands for.
export async function sshHostName(alias, on) {
  try {
    const r = await exec("ssh", ["-G", alias], { on });
    return (r.code === 0 && /^hostname (\S+)$/m.exec(r.stdout)?.[1]) || alias;
  } catch { return alias; }
}

// The GitHub repo around a folder: its main checkout and owner/name, or null when the folder
// isn't a git repo with a GitHub origin.
export async function repoAt(folder, on) {
  try {
    const top = await git(folder, ["rev-parse", "--show-toplevel"], on);
    if (!top.ok) return null;
    const common = await gitOrThrow(top.out, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on);
    const main = common.endsWith("/.git") ? common.slice(0, -5) : top.out;
    const remote = parseRemote((await git(top.out, ["remote", "get-url", "origin"], on)).out);
    if (!remote) return null;
    if (remote.ssh) remote.host = await sshHostName(remote.host, on);
    if (!/github/i.test(remote.host)) return null;
    return { top: top.out, main, on, host: remote.host, repo: remote.repo, name: remote.repo.split("/").pop() };
  } catch { return null; }
}

// Runs gh, trying the usual install folders when PATH doesn't have it. Only a program that
// couldn't start moves on to the next folder: one that ran and failed is the answer, so an
// API error is never hidden. Once a folder's program has started, it is the only one tried:
// a call that throws then (a timeout, a lost connection) is final, so a write is never sent
// twice. A `write` finds the program with a harmless --version first. `partial` returns
// stdout on a failed exit when it said anything, for callers that read a partial answer
// (gh exits 1 on any GraphQL error, even when the rest of the query succeeded).
const started = new Map(); // `${on}:${name}` -> the binary that ran
export async function cli(name, args, { write = false, partial = false, ...opts } = {}) {
  const key = `${opts.on ?? ""}:${name}`;
  if (write && !started.has(key)) await cli(name, ["--version"], { on: opts.on ?? null });
  let last;
  for (const bin of started.has(key) ? [started.get(key)] : [name, `/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`]) {
    let r;
    try { r = await exec(bin, args, { timeout: 120000, ...opts }); } catch (e) { if (started.has(key)) throw e; last = e; continue; }
    if (r.code === 127) { last = new Error(`${name} not found`); continue; }
    started.set(key, bin);
    if (r.code !== 0) {
      if (partial && (r.stdout ?? "").trim()) return r.stdout;
      const text = [...new Set([r.stdout, r.stderr].map((s) => (s ?? "").trim()).filter(Boolean))].join(" ").slice(0, 500);
      throw new Error(text || `${name} exited ${r.code}`);
    }
    return r.stdout;
  }
  throw new Error(`${name} isn't installed or can't start: ${msg(last)}`);
}

// git's error without the remote's banner noise ("remote:" lines, "=====" rules).
export function gitError(text) {
  const lines = (text ?? "").split("\n").map((l) => l.replace(/^remote:\s*/, "").trim())
    .filter((l) => l && !/^=+$/.test(l) && !/^Please make sure you have the correct access rights/.test(l) && l !== "and the repository exists.");
  return lines.join(" ").slice(0, 300);
}

// The refs a PR's code is fetched into, in the space's own clone. Nothing is checked out:
// your branch, index and working tree are never touched.
export const pullRef = (n, which) => `refs/review/pr-${n}/${which}`;

// Fetches a PR's head and its base branch into hidden refs. -> { head, base } (commit shas).
export async function fetchPull(clone, on, n, baseBranch) {
  const f = await git(clone, ["fetch", "--quiet", "--no-tags", "origin",
    `+refs/pull/${n}/head:${pullRef(n, "head")}`, `+refs/heads/${baseBranch}:${pullRef(n, "base")}`], on);
  if (!f.ok) throw new Error(`Couldn't fetch #${n}: ${gitError(f.err)}`);
  const head = await gitOrThrow(clone, ["rev-parse", pullRef(n, "head")], on);
  const base = await gitOrThrow(clone, ["rev-parse", pullRef(n, "base")], on);
  return { head, base };
}

export const hasCommit = async (clone, on, sha) => Boolean(sha) && (await git(clone, ["cat-file", "-e", `${sha}^{commit}`], on)).ok;

// Numbers each diff line once: old/new line numbers, kind (+ - space @).
// File headers (diff --git, index, ---/+++) only come before a file's first hunk; inside a
// hunk every line is content, so a removed "-- comment" (diff line "--- comment") or an
// added "++x" stays a row and the numbering after it stays right.
export function diffRows(text) {
  const rows = [];
  let old = 0, next = 0, inHunk = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) { inHunk = false; continue; }
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (m) { old = +m[1]; next = +m[2]; inHunk = true; rows.push({ kind: "@", text: line }); continue; }
    if (!inHunk) continue;
    const k = line[0];
    if (k === "-") rows.push({ kind: "-", old: old++, text: line.slice(1) });
    else if (k === "+") rows.push({ kind: "+", new: next++, text: line.slice(1) });
    else if (k === " ") rows.push({ kind: " ", old: old++, new: next++, text: line.slice(1) });
    // "\ No newline at end of file" and anything else: not a line of either file.
  }
  return rows;
}

// `git diff --numstat -z -M`: "add\tdel\tpath\0", or for a rename "add\tdel\t\0old\0new\0".
// -> [{ path, oldPath?, add, del, binary }]
export function numstat(out) {
  const parts = out.split("\0"), files = [];
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    const [a, d, ...rest] = parts[i].split("\t");
    let path = rest.join("\t"), oldPath = null;
    if (!path) { oldPath = parts[++i]; path = parts[++i]; }
    if (!path) continue;
    files.push({ path, ...(oldPath && oldPath !== path ? { oldPath } : {}), add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" });
  }
  return files;
}

// ---- searching a list ----
//
// The same rules as the launcher's start-from search: every word must appear, in
// any order, anywhere in the row's text; case does not matter. A "#42" is also
// matched as "42", and text with "/" or "-" is split so "dev/fix" finds
// "dev-fix-login". A quoted phrase matches as one.
const exact = (word) => word.replace(/^#/, "");
// "/" and "-" are the same in a query: "some/repo" finds "some-repo", and the reverse.
const loose = (text) => text.replace(/[/-]/g, " ").replace(/\s+/g, " ").trim();
const words = (text) => (String(text ?? "").match(/\S*"[^"]*"\S*|\S+/g) ?? [])
  .map((tok) => tok.replace(/^"|"$/g, "").toLowerCase()).filter(Boolean);

// -> (text) => boolean. `fields(row)` returns the text a row searches by.
export function matcher(query, fields) {
  const wanted = words(query).map((w) => ({ plain: w, bare: loose(exact(w)) }));
  if (!wanted.length) return () => true;
  return (row) => {
    const text = String(fields(row) ?? "").toLowerCase();
    const spread = loose(text);
    return wanted.every(({ plain, bare }) => text.includes(plain) || spread.includes(bare));
  };
}

// A typed PR reference as a pull URL, or null: a pull link, "owner/repo#12", "repo#12" (in
// the current repo's owner, else the org) or "#12" / "12" (in the current repo).
export function prRef(text, { repo = null, org = "" } = {}) {
  const raw = String(text ?? "").trim();
  const link = /^https:\/\/([\w.-]+)\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)(?:[/?#].*)?$/i.exec(raw);
  if (link) return `https://${link[1]}/${link[2]}/pull/${link[3]}`;
  const m = /^(?:(?:([\w.-]+)\/)?([\w.-]+)#|#?)([1-9]\d*)$/.exec(raw);
  if (!m) return null;
  const host = repo?.host ?? "github.com";
  if (!m[2]) return repo ? `https://${host}/${repo.repo}/pull/${m[3]}` : null;
  const owner = m[1] ?? repo?.repo.split("/")[0] ?? org;
  return owner ? `https://${host}/${owner}/${m[2]}/pull/${m[3]}` : null;
}

// A listed PR: its number (with or without "#"), title, author, repo and branch.
export const prFields = (r) => `${r.number} #${r.number} ${r.title} ${r.author ?? ""} ${r.repo} ${r.branch ?? ""}`;
