// Stacked PRs: a PR whose base branch is another open PR's head branch in the same repo sits
// on that PR. Lists draw each stack together, bottom first, with the upper PRs indented.

const key = (pr) => `${pr.repo}:${pr.branch}`;

// -> [{ pr, depth }] in the rows' order, except that a PR follows the one it sits on when both
// are in `rows`. A cycle or a missing base leaves a PR at the top level.
export function stackOrder(rows) {
  const heads = new Map(rows.filter((pr) => pr.branch).map((pr) => [key(pr), pr]));
  const parent = (pr) => {
    const p = pr.target ? heads.get(`${pr.repo}:${pr.target}`) : null;
    return p && p !== pr ? p : null;
  };
  const kids = new Map();
  const roots = [];
  for (const pr of rows) {
    const p = parent(pr);
    let up = p, seen = new Set([pr]);
    while (up && !seen.has(up)) { seen.add(up); up = parent(up); }
    if (p && !up) (kids.get(p) ?? kids.set(p, []).get(p)).push(pr);
    else roots.push(pr);
  }
  const out = [];
  const walk = (pr, depth) => { out.push({ pr, depth }); for (const k of kids.get(pr) ?? []) walk(k, depth + 1); };
  for (const pr of roots) walk(pr, 0);
  return out;
}

// -> Map(url -> { below: the PR it sits on | null, pos, size }) for every PR in a stack of two
// or more, across all `rows` (a stack can span the list's groups).
export function stackInfo(rows) {
  const order = stackOrder(rows);
  const info = new Map();
  let group = [];
  const close = () => {
    if (group.length > 1) group.forEach(({ pr, below }, i) => info.set(pr.url, { below, pos: i + 1, size: group.length }));
    group = [];
  };
  const chain = [];
  for (const { pr, depth } of order) {
    if (depth === 0) close();
    chain.length = depth;
    group.push({ pr, below: depth ? chain[depth - 1] : null });
    chain[depth] = pr;
  }
  close();
  return info;
}
