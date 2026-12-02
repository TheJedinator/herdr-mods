import { hostedAncestor, relationships, remotes } from "./github.js";

const HEADS = "refs/heads/";
const isOid = value => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value ?? "") && !/^0+$/.test(value);
const line = s => s.replace(/\n$/, "");
const errorText = e => e?.message ?? String(e);

export const branchName = row => row.ref ? row.ref.slice(HEADS.length) : null;

// Keep scans read-only, and calculate ancestry from real commits, not replace refs.
function gitAt(exec) {
  return async (cwd, args, codes = [0], timeout = 10000) => {
    const r = await exec("git", ["--no-replace-objects", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args], { cwd, on: null, timeout });
    if (!codes.includes(r.code)) throw new Error(r.stderr?.trim() || `git ${args[0]} exited with ${r.code}`);
    return r;
  };
}

async function text(git, cwd, args) {
  return line((await git(cwd, args)).stdout);
}

async function list(git, cwd) {
  const { stdout } = await git(cwd, ["worktree", "list", "--porcelain", "-z"]);
  const rows = [];
  for (const record of stdout.split("\0\0")) {
    if (!record) continue;
    const row = { main: rows.length === 0, locked: null, prunable: null, ref: null };
    for (const field of record.split("\0")) {
      const split = field.indexOf(" ");
      const key = split < 0 ? field : field.slice(0, split), value = split < 0 ? "" : field.slice(split + 1);
      if (key === "worktree") row.path = value;
      if (key === "HEAD") row.head = value;
      if (key === "branch" && value.startsWith(HEADS)) row.ref = value;
      if (key === "locked" || key === "prunable") row[key] = value;
      if (key === "bare" || key === "detached") row[key] = true;
    }
    if (!row.path) throw new Error("Could not read a worktree registration");
    rows.push(row);
  }
  return rows;
}

async function checkout(git, cwd) {
  // Separate fields: paths can contain newlines.
  const [top, common] = await Promise.all([
    text(git, cwd, ["rev-parse", "--show-toplevel"]),
    text(git, cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  ]);
  return { top, common };
}

async function directory(exec, path) {
  const result = await exec("test", ["-d", path], { on: null, timeout: 3000 });
  if (result.code !== 0 && result.code !== 1) throw new Error("Could not check worktree folder");
  return result.code === 0;
}

// Git can report a clean index during an in-progress operation; its state files
// are per-worktree and would be lost by removal.
async function operation(exec, gitDir) {
  const result = await exec("sh", ["-c", `
    for state in rebase-apply rebase-merge sequencer MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_START index.lock HEAD.lock; do
      if [ -e "$1/$state" ]; then printf '%s' "$state"; exit 0; fi
    done`, "worktree-state", gitDir], { on: null, timeout: 3000 });
  if (result.code !== 0) throw new Error("Could not check Git operation state");
  return result.stdout;
}

async function inspect(exec, git, repo, row) {
  if (row.bare) return { problem: "Bare repository" };
  try {
    if (!await directory(exec, row.path)) return { problem: "Missing or unavailable · not pruned" };
    if (row.prunable !== null) return { problem: "Broken registration · not pruned" };
    const found = await checkout(git, row.path);
    if (found.top !== row.path || found.common !== repo.common) return { problem: "Checkout does not match registration" };
    const gitDir = await text(git, row.path, ["rev-parse", "--absolute-git-dir"]);
    // Ignored files are disposable: non-forced `git worktree remove` deletes them.
    const { stdout } = await git(row.path, ["status", "--porcelain=v2", "-z", "--branch",
      "--ahead-behind", "--no-renames", "--untracked-files=normal", "--ignore-submodules=none"]);
    const status = { gitDir, changed: 0, ahead: null, behind: null, upstream: null, operation: null };
    let head, branch;
    for (const field of stdout.split("\0")) {
      if (field.startsWith("# branch.oid ")) head = field.slice(13);
      else if (field.startsWith("# branch.head ")) branch = field.slice(14);
      else if (field.startsWith("# branch.upstream ")) status.upstream = field.slice(18);
      else if (field.startsWith("# branch.ab ")) {
        const counts = /^# branch\.ab \+(\d+) -(\d+)$/.exec(field);
        if (counts) [status.ahead, status.behind] = [Number(counts[1]), Number(counts[2])];
      } else if (field && !field.startsWith("# ")) status.changed++;
    }
    if (!isOid(row.head) || head !== row.head || branch !== (branchName(row) ?? "(detached)")) {
      return { problem: head === "(initial)" ? "Unborn branch" : "Checkout changed · refresh to review" };
    }
    if (!status.changed && row.locked === null && !row.main && row.path !== repo.top) {
      status.operation = await operation(exec, gitDir);
    }
    return status;
  } catch (error) {
    return { problem: "Could not verify checkout", detail: errorText(error) };
  }
}

async function ancestor(git, cwd, from, into) {
  if (!isOid(from) || !isOid(into)) return false;
  const result = await git(cwd, ["merge-base", "--is-ancestor", from, into], [0, 1, 128]);
  return result.code === 0;
}

async function inHostedHistory(exec, git, cwd, head, base) {
  if (!isOid(head)) return false;
  const result = await git(cwd, ["merge-base", "--is-ancestor", head, base.head], [0, 1, 128]);
  return result.code === 0 || (result.code === 128 && await hostedAncestor(exec, base, head));
}

async function history(exec, git, cwd, row, hosted, localBase) {
  const branch = branchName(row);
  const open = hosted?.prs.find(pr => pr.state === "OPEN");
  const exact = hosted?.prs.find(pr => pr.state === "MERGED" && pr.headRefOid === row.head);
  const pr = open ?? exact ?? hosted?.prs[0];
  const defaults = [...(hosted?.defaults.values() ?? [])];
  const defaultBranch = defaults.some(base => base.branch === branch) || branch === localBase?.branch;
  let inDefault = false;
  for (const base of defaults) {
    if (await inHostedHistory(exec, git, cwd, row.head, base)) { inDefault = true; break; }
  }
  let merged = false;
  if (pr?.state === "MERGED" && pr.headRefOid === row.head && pr.headRepository?.nameWithOwner) {
    const base = hosted.defaults.get(pr.baseRepository?.nameWithOwner?.toLowerCase());
    merged = Boolean(base && pr.baseRefName === base.branch && await inHostedHistory(exec, git, cwd, pr.mergeCommit?.oid, base));
  }
  const inLocalDefault = !inDefault && localBase && await ancestor(git, cwd, row.head, localBase.head);
  const afterMerge = pr?.state === "MERGED" && row.head !== pr.headRefOid && await ancestor(git, cwd, pr.headRefOid, row.head);
  // A detached commit has no branch to query. Its GitHub default ancestry is
  // still useful to display, but cannot rule out an open PR for its former branch.
  const proof = branch && !defaultBranch && hosted?.complete && pr?.state !== "OPEN"
    ? (inDefault ? "default" : merged ? "merged-pr" : null) : null;
  return { proof, pr, inDefault, inLocalDefault, defaultBranch, merged, afterMerge, hosted };
}

async function localDefault(git, cwd) {
  const ref = await git(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], [0, 1]);
  const name = line(ref.stdout);
  if (ref.code !== 0 || !name.startsWith("refs/remotes/origin/")) return null;
  const resolved = await git(cwd, ["show-ref", "--hash", "--verify", "--", name], [0, 1, 128]);
  return { branch: name.slice("refs/remotes/origin/".length), head: resolved.code === 0 ? line(resolved.stdout) : null };
}

export function removalBlock(repo, row) {
  if (row.main || row.bare) return "Main worktree is protected";
  if (row.path === repo.top) return "Active worktree is protected";
  if (row.locked !== null) return "Worktree is locked";
  if (row.status.problem) return row.status.problem;
  if (row.status.changed) return "Worktree has changes";
  if (row.status.operation) return "A Git operation is in progress";
  if (row.history.pr?.state === "OPEN") return "Branch has an open PR";
  if (row.history.defaultBranch) return "Default branch is protected";
  if (!row.history.proof) return "Could not verify that this branch is merged and has no open PR";
  return null;
}

export function rowStates(repo, row) {
  const s = row.status, h = row.history, pr = h.pr;
  const states = [];
  if (row.main) states.push(row.bare ? "Bare" : "Main");
  if (row.path === repo.top) states.push("Active");
  if (h.defaultBranch) states.push("Default branch");
  if (row.locked !== null) states.push("Locked");
  if (s.problem && !row.bare) states.push(s.problem);
  if (s.operation) states.push("Git operation in progress");
  if (s.changed) states.push(`${s.changed} changed`);
  if (s.ahead > 0) states.push(`${s.ahead} ${h.inDefault || h.merged ? "ahead of upstream" : "unpushed"}`);
  if (s.behind > 0) states.push(`${s.behind} behind`);
  if (!row.ref && !row.bare && !s.problem) states.push("Detached");
  if (pr?.state === "OPEN") states.push(`#${pr.number} open`);
  else if (h.merged) states.push(`#${pr.number} merged`);
  else if (h.afterMerge) states.push(`Commits after #${pr.number}`);
  else if (pr?.state === "CLOSED") states.push(`#${pr.number} closed`);
  if (h.inDefault) states.push("In default branch");
  else if (h.inLocalDefault) states.push("In cached origin default");
  if (branchName(row) && !s.problem) {
    if (h.hosted?.complete && h.hosted.published && !pr) states.push("On origin, no PR");
    else if (h.hosted && !h.hosted.published && !pr && !h.inDefault && !s.ahead) states.push("Not on origin");
    if (!s.upstream) states.push("No upstream");
    else if (s.ahead === null) states.push("Upstream gone");
    if (!h.hosted?.complete) states.push("PR scope unverified");
  }
  return states.length ? states : ["Clean"];
}

// Display only: the HEAD's commits are already in a default branch, or it is the
// exact head of a merged PR. Removal still requires removalBlock's full proof.
export function mergeBadge(row) {
  const h = row.history, pr = h.pr;
  if (row.main || row.status.problem || h.defaultBranch || pr?.state === "OPEN") return null;
  if (!h.merged && !h.inDefault && !h.inLocalDefault) return null;
  return { label: pr?.state === "MERGED" ? "Merged" : "In default", verified: h.merged || h.inDefault };
}

export async function inventory(exec, cwd) {
  const git = gitAt(exec), repo = await checkout(git, cwd);
  const rows = await list(git, cwd);
  const [remote, base] = await Promise.all([
    remotes(exec, (at, args) => text(git, at, args), cwd).catch(() => null),
    localDefault(git, cwd).catch(() => null),
  ]);
  const requests = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(rows.length, 4) }, async () => {
    while (next < rows.length) {
      const row = rows[next++], branch = branchName(row);
      if (!requests.has(branch)) requests.set(branch, relationships(exec, remote, branch ?? "").catch(() => null));
      const [status, hosted] = await Promise.all([inspect(exec, git, repo, row), requests.get(branch)]);
      row.status = status;
      row.history = await history(exec, git, cwd, row, hosted, base);
      if (!removalBlock(repo, row) && await hiddenPaths(git, row.path).catch(() => true)) {
        row.status.problem = "Paths hidden from Git status, or index unavailable";
      }
    }
  }));
  return { ...repo, rows };
}

function currentRow(rows, repo, expected) {
  const found = rows.filter(row => row.path === expected.path);
  const row = found[0];
  if (found.length !== 1 || row.head !== expected.head || row.ref !== expected.ref || row.detached !== expected.detached) {
    throw new Error("Worktree registration, branch or HEAD changed · refresh to review");
  }
  if (row.main || row.bare || row.path === repo.top) throw new Error("Main and active worktrees are protected");
  if (row.locked !== null) throw new Error("Worktree is locked");
  if (row.prunable !== null) throw new Error("Broken registration · not pruned");
  return row;
}

async function deleteRef(exec, git, cwd, row) {
  const rows = await list(git, cwd);
  if (rows.some(w => w.ref === row.ref)) return "Branch kept: it is checked out elsewhere";
  // During a rebase or bisect Git may detach HEAD while still using its branch.
  for (const w of rows) {
    if (w.detached && await operation(exec, await text(git, w.path, ["rev-parse", "--absolute-git-dir"]))) {
      return "Branch kept: a detached worktree has a Git operation in progress";
    }
  }
  const ref = await text(git, cwd, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", "--", row.ref]);
  if (ref !== `${row.ref}\0${row.head}\0`) return "Branch kept: its ref changed";
  // Repeat after the slower checks. update-ref also compares the expected OID
  // under Git's ref lock; branch -d/-D cannot take that expected OID.
  if ((await list(git, cwd)).some(w => w.ref === row.ref)) return "Branch kept: it is checked out elsewhere";
  await git(cwd, ["update-ref", "--no-deref", "-d", row.ref, row.head]);
  return null;
}

// status cannot detect modifications hidden by assume-unchanged or a sparse
// index. Do not discard paths which Git was configured not to look at.
async function hiddenPaths(git, path) {
  const { stdout } = await git(path, ["ls-files", "-v", "-z"]);
  return /(?:^|\0)[a-zS] /.test(stdout);
}

// `allow` must still approve the active local space/terminals immediately before
// the Git command starts. The caller serializes calls; scans never call this.
export async function removeWorktree(exec, cwd, snapshot, expected, allow) {
  const git = gitAt(exec), repo = await checkout(git, cwd);
  if (repo.common !== snapshot.common || repo.top !== snapshot.top) throw new Error("Active checkout changed · refresh to review");
  const row = currentRow(await list(git, cwd), repo, expected);
  // Worktree-specific config can override the checkout's remotes. Read the
  // candidate's effective config too, before deciding which PRs are relevant.
  if (!await directory(exec, row.path)) throw new Error("Missing or unavailable · not pruned");
  const found = await checkout(git, row.path);
  if (found.top !== row.path || found.common !== repo.common) throw new Error("Checkout does not match registration");
  if (!row.ref) throw new Error("Cannot verify open PRs for a detached worktree");
  const gitText = (at, args) => text(git, at, args);
  const [remote, activeRemote] = await Promise.all([remotes(exec, gitText, row.path), remotes(exec, gitText, cwd)]);
  if (JSON.stringify(remote?.origin) !== JSON.stringify(activeRemote?.origin) ||
      JSON.stringify([...(remote?.repos ?? [])]) !== JSON.stringify([...(activeRemote?.repos ?? [])])) {
    throw new Error("This checkout uses different remotes; cannot verify its PR scope");
  }
  const hosted = await relationships(exec, remote, branchName(row));
  const refInfo = await text(git, row.path, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream:remoteref)%00%(push:remoteref)", "--", row.ref]);
  const [ref, head, symbolic, upstream, push] = refInfo.split("\0");
  if (ref !== row.ref || head !== row.head || symbolic || refInfo.includes("\n")) throw new Error("Worktree branch ref changed · refresh to review");
  if ([upstream, push].some(tracking => tracking && tracking !== row.ref &&
      ![...(hosted?.defaults.values() ?? [])].some(base => `${HEADS}${base.branch}` === tracking))) {
    throw new Error("Branch tracks or pushes to a different ref; open PR scope is uncertain");
  }
  row.history = await history(exec, git, cwd, row, hosted, await localDefault(git, cwd));
  row.status = await inspect(exec, git, repo, row);
  const block = removalBlock(repo, row);
  if (block) throw new Error(block);
  if (row.status.gitDir !== expected.status.gitDir) throw new Error("Worktree identity changed · refresh to review");
  if (await hiddenPaths(git, row.path)) throw new Error("Worktree has paths hidden from Git status");
  currentRow(await list(git, repo.top), repo, expected);
  if (await operation(exec, row.status.gitDir)) throw new Error("A Git operation is in progress");
  allow(row.path);

  try {
    await git(repo.top, ["worktree", "remove", "--", row.path], [0], 30000);
  } catch (error) {
    // Git can have unregistered the worktree despite a filesystem error.
    const remaining = await list(git, repo.top).catch(() => null);
    if (remaining && !remaining.some(w => w.path === row.path)) {
      return { warning: `Registration removed, but Git reported an error; branch kept: ${errorText(error)}` };
    }
    throw new Error(`Removal failed; branch kept. Refresh to verify: ${errorText(error)}`);
  }
  try { return { warning: await deleteRef(exec, git, repo.top, row) }; }
  catch (error) { return { warning: `Worktree removed; could not delete branch: ${errorText(error)}` }; }
}
