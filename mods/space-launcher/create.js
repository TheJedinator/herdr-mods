// Making a space from the launcher: the chosen agent in a folder, or in a worktree of
// the repo that folder is in. A worktree's branch starts from the repo's default
// branch, a local or origin branch, or a PR's head (a colleague's fork too).
//
// Remote reads are one ref at a time: `git fetch origin <branch>` costs a round trip,
// not a full fetch. A branch that already has a worktree is opened, not made again.

import { appHome, exec, hc, home, knownAgents, notify, panes, readTextFile, run, spaces } from "herdr";

const HEADS = "refs/heads/";
const ORIGIN = "refs/remotes/origin/";

const WORDS = [
  ["amber", "brisk", "calm", "crisp", "dense", "eager", "faint", "fleet", "glad", "hollow", "idle", "jolly",
   "keen", "lucid", "mild", "neat", "plain", "quiet", "rapid", "sharp", "tidy", "vast", "warm", "young"],
  ["anchor", "basin", "beacon", "bridge", "canyon", "cedar", "comet", "delta", "ember", "falcon", "garden",
   "harbor", "island", "juniper", "kettle", "ladder", "meadow", "needle", "orchard", "packet", "quarry",
   "ribbon", "saddle", "timber"],
];

export const generate = () => WORDS.map((list) => list[Math.floor(Math.random() * list.length)]).join("-");

// Generated and bare names use the optional prefix; qualified names are used as typed.
export function branchFor(typed, prefix) {
  const name = typed.trim() || generate();
  return !prefix || name.includes("/") ? name : `${prefix}/${name}`;
}

export async function git(cwd, args, timeout = 30_000) {
  const r = await exec("git", args, { cwd, timeout });
  return { ok: r.code === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.stdout ?? "").trim() };
}

// ~ as the home folder, with / separators (git takes them on Windows too).
export const expand = (path, userHome = home()) => {
  const user = userHome.replace(/\\/g, "/").replace(/\/$/, "");
  return path.replace(/\\/g, "/").replace(/^~(?=\/|$)/, user);
};

// A PR from what people paste: "123", "#123", or a pull request's link.
export const prNumber = (raw) => {
  const text = String(raw ?? "").trim();
  return Number(/^#?(\d+)$/.exec(text)?.[1] ?? /\/pull\/(\d+)\/?$/.exec(text)?.[1] ?? 0) || null;
};

// The repo's main checkout: a linked worktree's own top is not where a new worktree
// is added from.
export async function mainCheckout(cwd) {
  // exec rejects for a missing folder; that is "no repo here", not a failure.
  const top = await git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel"]).catch(() => ({ ok: false }));
  if (!top.ok) return null;
  const common = await git(top.out, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common.ok) return null;
  return common.out.endsWith("/.git") ? common.out.slice(0, -5) : top.out;
}

export const slug = (branch) => {
  const normalized = branch.normalize("NFC");
  const name = normalized.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
  if (name) return name;
  let hash = 2166136261;
  for (const char of normalized) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return `branch-${(hash >>> 0).toString(16).padStart(8, "0")}`;
};

// Where worktrees go: settings.json's worktrees.directory, else ~/.herdr/worktrees.
export async function worktreeRoot() {
  let directory = "~/.herdr/worktrees";
  try {
    const raw = await readTextFile(`${appHome()}/settings.json`);
    const saved = (raw === null ? {} : JSON.parse(raw))?.worktrees?.directory;
    if (typeof saved === "string" && saved.trim()) directory = saved;
  } catch {}
  return expand(directory).replace(/\/+$/, "");
}

export async function projectsFile() {
  const dir = appHome();
  const [raw, localRaw] = await Promise.all([
    readTextFile(`${dir}/projects.json`),
    readTextFile(`${dir}/projects.local.json`),
  ]);
  const data = raw === null ? {} : JSON.parse(raw);
  const local = localRaw === null ? {} : JSON.parse(localRaw);
  return {
    defaultAgent: typeof data?.default_agent === "string" && data.default_agent ? data.default_agent : "yukon",
    branchPrefix: local?.branch_prefix ?? "",
    projects: (local?.projects ?? []).filter((e) => typeof e?.path === "string"),
  };
}

// How to start an agent: its knownAgents() entry's run, else its key.
export async function argvFor(key) {
  try {
    const agent = (await knownAgents()).find((a) => a.key === key);
    if (agent?.run?.length) return agent.run;
  } catch {}
  return [key];
}

// gh, trying the folders a Dock launch leaves off PATH. null when it can't answer.
async function gh(cwd, args, timeout = 20_000) {
  for (const bin of ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"]) {
    let r;
    try { r = await exec(bin, args, { cwd, timeout }); } catch { continue; }
    if (r.code === 127) continue;
    if (r.code !== 0) return null;
    try { return JSON.parse(r.stdout); } catch { return null; }
  }
  return null;
}

const hasRef = async (repo, ref) => (await git(repo, ["show-ref", "--verify", "--quiet", ref])).ok;

// The worktree that has `branch` checked out, if one does.
export async function worktreeOn(repo, branch) {
  const list = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
  if (!list.ok) return null;
  for (const record of list.out.split("\0\0")) {
    const fields = record.split("\0");
    if (fields.includes(`branch ${HEADS}${branch}`)) return fields[0].slice("worktree ".length);
  }
  return null;
}

// Everything local that a worktree can start from, with no network: origin's default
// branch, every local branch, and origin's, most recently committed first. Branches
// with a worktree say where it is.
export async function branches(repo) {
  const [head, refs, trees] = await Promise.all([
    git(repo, ["symbolic-ref", "--quiet", "--short", `${ORIGIN}HEAD`]),
    git(repo, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads", ORIGIN]),
    git(repo, ["worktree", "list", "--porcelain", "-z"]),
  ]);
  const open = new Map(); // branch -> its worktree
  for (const record of trees.ok ? trees.out.split("\0\0") : []) {
    const fields = record.split("\0");
    const path = fields[0]?.slice("worktree ".length);
    const ref = fields.find((f) => f.startsWith("branch "))?.slice("branch ".length);
    if (path && ref?.startsWith(HEADS)) open.set(ref.slice(HEADS.length), path);
  }
  const local = new Set(), remote = new Set();
  for (const name of refs.ok ? refs.out.split("\n") : []) {
    if (!name || name === "HEAD") continue;
    if (name.startsWith("origin/")) { if (name !== "origin/HEAD") remote.add(name.slice(7)); }
    else local.add(name);
  }
  const names = [...local, ...[...remote].filter((name) => !local.has(name))];
  return {
    defaultBranch: head.ok && head.out.startsWith("origin/") ? head.out.slice(7) : null,
    branches: names.map((name) => ({ name, local: local.has(name), remote: remote.has(name), worktree: open.get(name) ?? null })),
  };
}

// The repo's open PRs, for the same list. Empty when gh can't answer.
export async function pullRequests(repo) {
  const prs = await gh(repo, ["pr", "list", "--state", "open", "--limit", "100", "--json", "number,title,headRefName,isCrossRepository"]);
  return Array.isArray(prs)
    ? prs.filter((p) => Number.isInteger(p?.number) && typeof p.headRefName === "string")
      .map((p) => ({ number: p.number, title: p.title ?? "", branch: p.headRefName ?? "", fork: Boolean(p.isCrossRepository) }))
    : [];
}

// A big repo has thousands of branches: only what the filter names is built, and only
// so many rows. Unfiltered, a few PRs leave room for branches.
const MOST = 60;
const FEW_PRS = 3;

// The launcher's "start from" list, in the order it is shown: a few open PRs first
// (you are usually here for one), then branches, newest first, locals ahead of
// origin's. `filter` follows `search` below: every word, in any order, anywhere in
// a branch's name or a PR's number, title or head branch. A section with no match
// is dropped, so what remains is the answer.
const exact = (word) => word.replace(/^#/, "");
const words = (text) => (String(text ?? "").match(/\S*"[^"]*"\S*|\S+/g) ?? [])
  .map((tok) => tok.replace(/^"|"$/g, "").toLowerCase()).filter(Boolean);

// -> (text) => boolean: every word appears, in any order; "/" and "-" are the same.
export function search(query) {
  const wanted = words(query).map((w) => ({ plain: w, bare: exact(w) }));
  if (!wanted.length) return () => true;
  return (text) => {
    const lower = String(text ?? "").toLowerCase();
    const loose = lower.replace(/[/-]/g, " ");
    return wanted.every(({ plain, bare }) => lower.includes(plain) || loose.includes(bare));
  };
}

export function listStarts({ available, prs = [], filter = "" } = {}) {
  const f = String(filter).trim();
  const has = search(f);
  const known = n => n === available?.defaultBranch ? " (default)" : "";
  const rows = [];
  if (!f) rows.push({ kind: "default", label: "origin's default branch", hint: available?.defaultBranch ?? "" });
  const matchedPrs = [];
  for (const p of prs) {
    if (!has(`#${p.number} ${p.number} ${p.title} ${p.branch}`)) continue;
    matchedPrs.push({ kind: "pr", number: p.number, label: `#${p.number} ${p.title}`.trim(), hint: p.branch, fork: p.fork });
    if (matchedPrs.length >= (f ? MOST : FEW_PRS)) break;
  }
  if (matchedPrs.length) rows.push({ kind: "header", label: "Pull requests" }, ...matchedPrs);
  const matchedBranches = [];
  for (const b of available?.branches ?? []) {
    if (!has(b.name)) continue;
    matchedBranches.push({ kind: "branch", name: b.name, label: b.name + known(b.name),
      hint: b.worktree ? "open worktree" : b.local ? "local" : "origin" });
    if (matchedBranches.length >= MOST) break;
  }
  if (matchedBranches.length) rows.push({ kind: "header", label: "Branches" }, ...matchedBranches);
  return rows;
}

// What typed text in the start-from field means: a PR when it has a PR's shape
// ("#123", "123" that names no branch, a pull link), else the branch it names, else a
// branch to fetch from origin. -> { kind: "pr", number } | { kind: "branch", name }
// | { kind: "default" } for empty text.
export function typedStart(text, rows = []) {
  const raw = String(text ?? "").trim();
  if (!raw) return { kind: "default" };
  const linked = /\/pull\/\d+/.test(raw) ? prNumber(raw) : null;
  if (linked) return { kind: "pr", number: linked };
  const name = raw.replace(/^origin\//, "");
  const hit = rows.find((r) => r.kind === "branch" && r.name.toLowerCase() === name.toLowerCase());
  if (hit) return { kind: "branch", name: hit.name };
  // A bare number that names no branch is still a PR number.
  const number = /^#?\d+$/.test(raw) ? prNumber(raw) : null;
  return number ? { kind: "pr", number } : { kind: "branch", name };
}

// One branch from origin: a round trip, not a full fetch.
const fetchBranch = (repo, name) => git(repo, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${name}:${ORIGIN}${name}`]);

const clean = (name) => String(name ?? "").trim().replace(/^origin\//, "");

// The ref a new worktree's branch starts from, and the name it takes when none is
// typed. `start`: { kind: "default" } | { kind: "branch", name } | { kind: "pr", number }.
export async function planStart(repo, start) {
  if (start?.kind === "pr") {
    const n = Number(String(start.number ?? "").replace(/^#/, ""));
    if (!Number.isInteger(n) || n <= 0) throw new Error("A PR is a whole number, e.g. 123.");
    const meta = await gh(repo, ["pr", "view", String(n), "--json", "headRefName,isCrossRepository"]);
    // A same-repo PR keeps its own branch name, so a push updates the PR itself.
    if (meta?.headRefName && !meta.isCrossRepository) {
      const name = meta.headRefName;
      if (await hasRef(repo, `${HEADS}${name}`)) return { ref: name, branch: name };
      const fetched = await fetchBranch(repo, name);
      if (!fetched.ok && !(await hasRef(repo, `${ORIGIN}${name}`))) throw new Error(fetched.err || `Couldn't fetch ${name}.`);
      return { ref: `origin/${name}`, branch: name };
    }
    // A fork's PR (or one gh can't describe) comes from GitHub's pull ref.
    const local = `pr-${n}`;
    if (await hasRef(repo, `${HEADS}${local}`)) return { ref: local, branch: local };
    const fetched = await git(repo, ["fetch", "--quiet", "--no-tags", "origin", `+refs/pull/${n}/head:${ORIGIN}${local}`]);
    if (!fetched.ok) throw new Error(fetched.err || `Couldn't fetch PR #${n}.`);
    return { ref: `origin/${local}`, branch: local };
  }
  if (start?.kind === "branch") {
    const name = clean(start.name);
    if (!name) throw new Error("Choose a branch to start from.");
    // A local branch is checked out as it is: it may hold commits that aren't pushed.
    // Either way the worktree takes the branch's name unless another is typed.
    if (await hasRef(repo, `${HEADS}${name}`)) return { ref: name, branch: name };
    const fetched = await fetchBranch(repo, name);
    if (fetched.ok || (await hasRef(repo, `${ORIGIN}${name}`))) return { ref: `origin/${name}`, branch: name };
    throw new Error(`There is no branch ${name}, here or on origin.`);
  }
  const head = await git(repo, ["symbolic-ref", "--quiet", "--short", `${ORIGIN}HEAD`]);
  let name = head.ok ? head.out.replace(/^origin\//, "") : "";
  if (!name) {
    for (const candidate of ["main", "master"]) {
      if (await hasRef(repo, `${ORIGIN}${candidate}`)) { name = candidate; break; }
    }
  }
  if (!name) throw new Error("Find origin's default branch first, or pick a branch to start from.");
  // Refreshed, but an offline answer still counts: the local ref is what git uses.
  await fetchBranch(repo, name);
  return { ref: `origin/${name}`, branch: null };
}

const spaceAt = async (folder, cx) => {
  const until = Date.now() + 3000;
  let space;
  while (!(space = spaces().find((s) => s.folder === folder)) && Date.now() < until) await cx.sleep(50);
  return space ?? null;
};

// A failing setup only warns: the person's shell stays in the new space.
async function setup(command, space, cx) {
  try {
    let terminal;
    for (const until = Date.now() + 3000; Date.now() < until; await cx.sleep(50)) {
      const tab = spaces().find((s) => s.id === space.id)?.tabs?.[1];
      terminal = tab && panes().find((p) => p.tab === tab.id && p.terminal)?.terminal;
      if (terminal) break;
    }
    if (!terminal) throw new Error("Its terminal has not started yet.");
    const sent = await hc(["send", terminal, `${command}\n`]);
    if (sent.code !== 0) throw new Error(sent.stderr || "hc send failed.");
  } catch (error) {
    notify({ level: "warning", title: "Setup failed", body: String(error) });
  }
}

// Opens the space at `folder`, or shows the one already there. In a repo the space
// gets a shell tab too, running the project's setup command.
async function open(folder, agent, argv, setupCommand, cx) {
  const existing = spaces().find((s) => s.folder === folder);
  if (existing) {
    run("space.select", { id: existing.id });
    return { path: folder, space: existing.id };
  }
  run("space.new", { folder, tab: agent, argv });
  const space = await spaceAt(folder, cx);
  if (!space) throw new Error(`The new space did not appear. ${folder} is there.`);
  if (!setupCommand) return { path: folder, space: space.id };
  run("tab.new", { space: space.id, folder, focus: false });
  await setup(setupCommand, space, cx);
  return { path: folder, space: space.id };
}

// -> { path, branch, space, made, reused }: `made` a worktree was created, `reused`
// one already existed for that branch.
export async function createSpace({ folder, typed, agent, start }, step, cx) {
  const dir = expand(folder || home()).replace(/\/+$/, "");
  const inside = await exec("sh", ["-c", '[ -d "$1" ]', "space-launcher", dir]).catch(() => ({ code: 1 }));
  if (inside.code !== 0) throw new Error(`${dir} is not a folder.`);
  const argv = await argvFor(agent);
  const repo = await mainCheckout(dir);
  if (!repo) {
    step("opening space…");
    const opened = await open(dir, agent, argv, null, cx);
    return { ...opened, branch: null, made: false, reused: false };
  }

  const name = repo.split("/").pop();
  const { branchPrefix, projects } = await projectsFile();
  const configured = projects.find((e) => expand(e.path).replace(/\/+$/, "") === repo)?.setup;
  const setupCommand = typeof configured === "string" && configured.trim() ? configured.trim() : null;

  step("fetching…");
  const plan = await planStart(repo, start);
  // A PR names its branch; otherwise the typed name or a generated one.
  const branch = typed.trim() ? branchFor(typed, branchPrefix) : plan.branch ?? branchFor("", branchPrefix);

  // The branch may already be checked out somewhere: show that, never a second copy.
  const existing = await worktreeOn(repo, branch);
  if (existing) {
    step("opening space…");
    const opened = await open(existing, agent, argv, setupCommand, cx);
    return { ...opened, branch, made: false, reused: true };
  }

  const path = `${await worktreeRoot()}/${name}/${slug(branch)}`;
  step("creating worktree…");
  const local = await hasRef(repo, `${HEADS}${branch}`);
  const add = await git(repo, ["worktree", "add", ...(local ? [path, branch] : ["-b", branch, path, plan.ref])], 600_000);
  if (!add.ok) throw new Error(add.err || "git worktree add failed.");

  step("opening space…");
  const opened = await open(path, agent, argv, setupCommand, cx);
  return { ...opened, branch, made: true, reused: false };
}
