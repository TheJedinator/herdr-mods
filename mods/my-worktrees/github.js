const QUERY = `query($owner: String!, $repo: String!, $branch: String!, $ref: String!) {
  repository(owner: $owner, name: $repo) {
    ...worktreeBase
    parent { ...worktreeBase }
  }
}
fragment worktreeBase on Repository {
  nameWithOwner
  defaultBranchRef { name target { oid } }
  ref(qualifiedName: $ref) { target { oid } }
  pullRequests(first: 50, headRefName: $branch, orderBy: {field: CREATED_AT, direction: DESC}) {
    pageInfo { hasNextPage }
    nodes {
      number state url createdAt headRefName headRefOid baseRefName
      headRepository { nameWithOwner }
      baseRepository { nameWithOwner }
      mergeCommit { oid }
    }
  }
}`;

const github = host => host === "github.com" || host.endsWith(".ghe.com");
const lower = repo => repo.toLowerCase();
const oid = value => typeof value === "string" && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value) && !/^0+$/.test(value);

async function identify(exec, url) {
  const scp = /^(?:[^@/:]+@)?([\w.-]+):([\w.-]+\/[\w.-]+)\/?$/.exec(url);
  const match = scp ?? /^(?:https?|ssh):\/\/(?:[^@/]+@)?([\w.-]+)(?::\d+)?\/([\w.-]+\/[\w.-]+)\/?$/.exec(url);
  if (!match) return null;
  let host = match[1].toLowerCase();
  if (!github(host) && !host.startsWith("-") && (scp || url.startsWith("ssh:"))) {
    const result = await exec("ssh", ["-G", "--", host], { on: null, timeout: 3000 }).catch(() => null);
    host = /^hostname (\S+)$/m.exec(result?.stdout ?? "")?.[1]?.toLowerCase() ?? host;
  }
  return github(host) ? { host, repo: lower(match[2].replace(/\.git$/i, "")) } : null;
}

// Do not infer safety from origin if another configured fetch/push destination
// might be where the branch is being worked on. A fork and its parent are covered.
export async function remotes(exec, git, cwd) {
  const names = (await git(cwd, ["remote"])).split("\n").filter(Boolean);
  if (!names.includes("origin")) return null;
  const repos = new Map();
  const urls = new Map();
  for (const name of names) {
    const fetch = await git(cwd, ["remote", "get-url", "--all", "--", name]);
    const push = await git(cwd, ["remote", "get-url", "--push", "--all", "--", name]);
    const references = [];
    for (const url of new Set(`${fetch}\n${push}`.split("\n").filter(Boolean))) {
      if (!urls.has(url)) urls.set(url, await identify(exec, url));
      references.push(urls.get(url));
    }
    repos.set(name, references);
  }
  const origin = repos.get("origin")[0];
  return origin ? { origin, repos } : null;
}

async function api(exec, host, endpoint, args) {
  // GUI launches may not have Homebrew on PATH. Do not retry an API error.
  for (const bin of ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"]) {
    const result = await exec(bin, ["api", "--hostname", host, endpoint, ...args], { on: null, timeout: 12000 }).catch(() => null);
    if (!result || result.code === 127) continue;
    if (result.code === 0) return JSON.parse(result.stdout);
    break;
  }
  throw new Error("GitHub status unavailable");
}

async function query(exec, host, repo, branch) {
  const [owner, name] = repo.split("/");
  const data = await api(exec, host, "graphql", ["-f", `query=${QUERY}`, "-f", `owner=${owner}`, "-f", `repo=${name}`,
    "-f", `branch=${branch}`, "-f", `ref=refs/heads/${branch}`]);
  const repository = data.data?.repository;
  if (!data.errors?.length && lower(repository?.nameWithOwner ?? "") === repo) return repository;
  throw new Error("GitHub status unavailable");
}

// Compare immutable IDs if the verified server tip has advanced beyond the
// local fetch. Never fetch, update refs or infer ancestry from a stale tip.
export async function hostedAncestor(exec, base, ancestor) {
  try {
    const result = await api(exec, base.host, `repos/${base.repo}/compare/${ancestor}...${base.head}?per_page=1`,
      ["--jq", "{base: .base_commit.sha, mergeBase: .merge_base_commit.sha, status}"]);
    return result.base === ancestor && result.mergeBase === ancestor && (result.status === "ahead" || result.status === "identical");
  } catch { return false; }
}

export async function relationships(exec, remote, branch) {
  if (!remote) return null;
  const { origin, repos } = remote;
  const source = await query(exec, origin.host, origin.repo, branch);
  const bases = new Map([source, source.parent].filter(Boolean).map(base => [lower(base.nameWithOwner), base]));
  const covered = [...repos.values()].every(list => list.length && list.every(r => r?.host === origin.host && bases.has(r.repo)));
  const prs = [];
  let complete = true;
  for (const [id, base] of bases) {
    const pulls = base.pullRequests;
    if (!Array.isArray(pulls?.nodes) || pulls.pageInfo?.hasNextPage !== false) complete = false;
    for (const pr of pulls?.nodes ?? []) {
      if (!pr || !["OPEN", "MERGED", "CLOSED"].includes(pr.state) || pr.headRefName !== branch || lower(pr.baseRepository?.nameWithOwner ?? "") !== id) {
        complete = false;
        continue;
      }
      // An open same-named branch from an unrelated fork is not this worktree.
      // If GitHub no longer knows that fork, do not infer that it is unrelated.
      const head = lower(pr.headRepository?.nameWithOwner ?? "");
      if (bases.has(head) || (!head && pr.state === "OPEN")) prs.push(pr);
    }
  }
  const defaults = new Map();
  for (const [id, base] of bases) {
    const ref = base.defaultBranchRef;
    if (ref?.name && oid(ref.target?.oid)) defaults.set(id, { host: origin.host, repo: id, branch: ref.name, head: ref.target.oid });
  }
  prs.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  return { complete: covered && complete && defaults.size === bases.size, defaults, prs, published: oid(source.ref?.target?.oid) };
}
