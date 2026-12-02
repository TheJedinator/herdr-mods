// What diffr reviews against. `git(args)` resolves { code, stdout }.
// main: props.base, else origin/HEAD, else origin/main|master, else main|master.
// stack: where HEAD left main (null on main itself).
// `focus`: the branch whose stack is shown (default: the checkout).
// tip: null when that is the checkout (diffs include the working tree), else its commit.
// layers: the PRs of the stack, top (the focused branch) first. Each is
// { name, head (null: the working tree), parent (branch name, null: main), base (merge base with it) }.
// A layer's parent is the closest other branch already merged into it and
// not into main; merges of a parent into its child count, so no first-parent walk.
// `cache` (an object kept by the caller) skips the walk while HEAD and the branch tips stay put.
export async function stack(git, prefer, cache = {}, focus = null) {
  const out = async (args) => { const r = await git(args); return r.code === 0 ? r.stdout.trim() : null; };
  const current = await out(["rev-parse", "--abbrev-ref", "HEAD"]);
  const checkout = !focus || focus === current, branch = checkout ? current : focus;
  const head = await out(["rev-parse", "--verify", "-q", checkout ? "HEAD" : `${focus}^{commit}`]);
  const tipOf = checkout ? null : head;
  let main = typeof prefer === "string" && prefer ? prefer : null;
  if (!main) main = await out(["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
  if (!main) for (const b of ["origin/main", "origin/master", "main", "master"]) { if (await out(["rev-parse", "--verify", "-q", b]) !== null) { main = b; break; } }
  const none = { branch, main, tip: tipOf, stack: null, layers: [] };
  if (!main || !head) return none;
  const mb = await out(["merge-base", main, head]);
  if (!mb || mb === head) return none;
  const refs = await out(["for-each-ref", `--merged=${head}`, `--no-merged=${main}`, "--format=%(objectname) %(refname:short)", "refs/heads", "refs/remotes"]);
  const signature = `${main}|${head}|${checkout}|${refs}`;
  if (cache.signature === signature) return cache.value;
  const skip = new Set([branch, `origin/${branch}`, main]);
  const candidates = [];
  for (const line of (refs ?? "").split("\n")) {
    const [sha, ref] = line.split(" ");
    if (!sha || !ref || skip.has(ref) || ref.endsWith("/HEAD")) continue;
    candidates.push({ sha, ref, name: ref.replace(/^origin\//, ""), local: !ref.startsWith("origin/") });
  }
  const used = new Set([branch]);
  // The closest unused candidate merged into `tip`; `top`: the checkout itself, where a parent may share its tip
  // (a branch just made from it). Elsewhere a shared tip is as likely a child, so it is skipped.
  const parentOf = async (tip, top) => {
    let best = null;
    for (const c of candidates) {
      if (used.has(c.name) || (!top && c.sha === tip)) continue;
      if (!top && (await git(["merge-base", "--is-ancestor", c.sha, tip])).code !== 0) continue;
      const count = Number(await out(["rev-list", "--count", `${c.sha}..${tip}`]));
      if (!Number.isFinite(count)) continue;
      if (!best || count < best.count || (count === best.count && c.local && !best.local)) best = { ...c, count };
    }
    return best;
  };
  const layers = [];
  let name = branch, tip = head, top = true;
  for (let depth = 0; depth < 10; depth++) {
    const p = await parentOf(tip, top && checkout);
    const base = await out(["merge-base", p ? p.sha : main, tip]);
    layers.push({ name, head: top ? tipOf : tip, parent: p ? p.name : null, base });
    if (!p) break;
    used.add(p.name); name = p.name; tip = p.sha; top = false;
  }
  const value = { branch, main, tip: tipOf, stack: mb, layers };
  cache.signature = signature; cache.value = value;
  return value;
}

