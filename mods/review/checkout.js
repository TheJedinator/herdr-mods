import { appHome, hc, home, knownAgents, notify, panes, pickFolder, readTextFile, run, spaces } from "herdr";
import { git, gitError, fetchPull, pullRef, repoAt } from "./lib.js";
import { worktreeRoot } from "./agents.js";
import { rememberClone } from "./clones.js";

// Working on any PR locally: a worktree of its branch in the repo's clone, opened as a Herdr
// space with the default agent and a shell. Nothing existing is moved, reset or overwritten.

const heads = "refs/heads/";
const expand = (path, home) => path.replace(/^~(?=\/|$)/, home);

// The worktree that has `branch` checked out. -> path | null
export async function worktreeOf(clone, on, branch) {
  const list = await git(clone, ["worktree", "list", "--porcelain", "-z"], on);
  if (!list.ok) return null;
  for (const record of list.out.split("\0\0")) {
    const fields = record.split("\0");
    if (fields.includes(`branch ${heads}${branch}`)) return fields[0].slice("worktree ".length);
  }
  return null;
}

// The local branch for a PR: its own name for a same-repo PR, pr-N for a fork's.
export const localBranch = (r) => (r.fork ? `pr-${r.number}` : r.branch);

// A clone for the PR's repo: the one the tab has, else one picked by hand (and remembered).
async function cloneOf(r) {
  if (r.clone) return { main: r.clone, on: r.on ?? null };
  const path = await pickFolder({ prompt: `Choose a local clone of ${r.repo}` });
  if (!path) return null;
  const found = await repoAt(path, null);
  if (found?.repo.toLowerCase() !== r.repo.toLowerCase()) throw new Error(`${path} is not a clone of ${r.repo}`);
  rememberClone(r.repo, found.main);
  return { main: found.main, on: null };
}

// Makes the worktree if the branch has none. Same-repo PRs track origin, so pushes update
// the PR; a fork's branch has no upstream. -> { path, on, made } | null when no clone was chosen
export async function checkout(r) {
  const c = await cloneOf(r);
  if (!c) return null;
  const branch = localBranch(r);
  const existing = await worktreeOf(c.main, c.on, branch);
  if (existing) return { path: existing, on: c.on, made: false, clone: c.main };
  if (r.fork) await fetchPull(c.main, c.on, r.number, r.target);
  else {
    const f = await git(c.main, ["fetch", "--quiet", "--no-tags", "origin", `+${heads}${branch}:refs/remotes/origin/${branch}`], c.on);
    if (!f.ok) throw new Error(`Couldn't fetch ${branch}: ${gitError(f.err)}`);
  }
  const local = (await git(c.main, ["show-ref", "--verify", "--quiet", `${heads}${branch}`], c.on)).ok;
  const path = `${await worktreeRoot(c.on)}/${r.repo}/pr-${r.number}`;
  // An existing local branch is used as it is: it may hold commits that aren't pushed.
  const args = local ? [path, branch] : r.fork ? ["-b", branch, path, pullRef(r.number, "head")] : ["--track", "-b", branch, path, `origin/${branch}`];
  const add = await git(c.main, ["worktree", "add", ...args], c.on);
  if (!add.ok) throw new Error(`git worktree add: ${gitError(add.err)}`);
  return { path, on: c.on, made: true, clone: c.main };
}

// The space whose folder is `path`, if one is open.
export const spaceAt = (path, on) => spaces().find((s) => s.folder === path && (s.machine ?? null) === (on ?? null)) ?? null;

// The space a PR's tab belongs in: its worktree's, else its clone's (the main checkout's, else
// any space in the repo), else null for the current one. `c` is cloneFor's result.
export async function prSpace(r, c) {
  if (!c) return null;
  const fork = r.fork ?? Boolean(r.headRepo && r.headRepo.toLowerCase() !== r.repo.toLowerCase());
  const tree = r.branch ? await worktreeOf(c.main, c.on, localBranch({ ...r, fork })).catch(() => null) : null;
  return (tree && spaceAt(tree, c.on)) ?? spaceAt(c.main, c.on) ?? spaces().find((s) => s.id === c.space) ?? null;
}

// Shows the worktree's space, or opens one: the default agent first, a shell second, then the
// project's setup command in the shell (projects.local.json, keyed by the main checkout).
export async function openSpace({ path, on, clone }, name, cx) {
  const open = spaceAt(path, on);
  if (open) { run("space.select", { id: open.id }); return; }
  const dir = appHome();
  const [raw, localRaw] = await Promise.all([readTextFile(`${dir}/projects.json`), readTextFile(`${dir}/projects.local.json`)]);
  const key = (raw === null ? {} : JSON.parse(raw))?.default_agent ?? "omp";
  const program = (await knownAgents({ on })).find((p) => p.key === key && p.installed && p.run?.length);
  run("space.new", { folder: path, name, tab: key, argv: program?.run ?? [key], machine: on ?? "" });
  let space;
  for (const until = Date.now() + 3000; !(space = spaceAt(path, on)) && Date.now() < until;) await cx.sleep(50);
  if (!space) throw new Error(`The new space did not appear. ${path} is there.`);
  run("tab.new", { space: space.id, folder: path, focus: false });
  const projects = (localRaw === null ? {} : JSON.parse(localRaw))?.projects ?? [];
  const setup = clone && projects.find((e) => typeof e?.path === "string" && expand(e.path, home()).replace(/\/+$/, "") === clone)?.setup;
  if (typeof setup !== "string" || !setup.trim()) return;
  let terminal;
  for (const until = Date.now() + 3000; Date.now() < until; await cx.sleep(50)) {
    const tab = spaces().find((s) => s.id === space.id)?.tabs?.[1];
    terminal = tab && panes().find((p) => p.tab === tab.id && p.terminal)?.terminal;
    if (terminal) break;
  }
  const sent = terminal ? await hc(["send", terminal, `${setup.trim()}\n`]) : null;
  if (!sent || sent.code !== 0) notify({ level: "warning", title: "Setup failed", body: sent?.stderr || "The shell has not started yet." });
}

// Opens diffr on the worktree, beside its agent when it has one.
export function openDiffr(path, on) {
  const space = spaceAt(path, on);
  if (space) run("space.select", { id: space.id });
  const tabs = new Set(space?.tabs?.map((t) => t.id) ?? []);
  const pane = panes().find((p) => tabs.has(p.tab) && p.program?.agent) ?? panes().find((p) => tabs.has(p.tab) && p.terminal);
  run("pane.split", { direction: "right", mod: "diffr", props: { cwd: path }, ...(pane ? { pane: pane.pane } : {}) });
}
