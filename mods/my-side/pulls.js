// Query by head branch name in both the origin repo and its parent (for forks).
// The ref lookup independently tells us whether the branch is published.
const QUERY = `query($owner: String!, $repo: String!, $branch: String!, $ref: String!) {
  repository(owner: $owner, name: $repo) {
    nameWithOwner
    ref(qualifiedName: $ref) { name }
    ...history
    parent { ...history }
  }
}
fragment history on Repository {
  pullRequests(first: 20, states: [OPEN, MERGED, CLOSED], headRefName: $branch, orderBy: {field: CREATED_AT, direction: DESC}) {
    nodes {
      number url state createdAt headRefName headRefOid headRepository { nameWithOwner }
      isDraft reviewDecision mergeable mergeStateStatus
    }
  }
}`;

const isGitHub = host => host === "github.com" || host.endsWith(".ghe.com");

async function githubRemote(exec, url, on) {
  const scp = /^(?:[^@/:]+@)?([\w.-]+):([\w.-]+\/[\w.-]+)\/?$/.exec(url);
  const remote = scp ?? /^(?:https?|ssh):\/\/(?:[^@/]+@)?([\w.-]+)(?::\d+)?\/([\w.-]+\/[\w.-]+)\/?$/.exec(url);
  if (!remote) return null;
  let host = remote[1].toLowerCase();
  if (!isGitHub(host) && (scp || url.startsWith("ssh:"))) {
    const r = await exec("ssh", ["-G", "--", host], { on, timeout: 3000 });
    if (r.code === 0) host = (/^hostname (\S+)$/m.exec(r.stdout)?.[1] ?? host).toLowerCase();
  }
  return isGitHub(host) ? { host, repo: remote[2].replace(/\.git$/, "") } : null;
}

async function graphql(exec, on, host, args) {
  // Dock launches may not have Homebrew on PATH. Don't retry an API error.
  for (const bin of ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"]) {
    const r = await exec(bin, ["api", "--hostname", host, "graphql", "-f", `query=${QUERY}`, ...args], { on, timeout: 10000 }).catch(() => null);
    if (!r || r.code === 127) continue;
    if (r.code === 0) return JSON.parse(r.stdout).data.repository;
    break;
  }
  throw new Error("GitHub status unavailable");
}

function openBadge(pr) {
  const { number, url, isDraft, reviewDecision, mergeable, mergeStateStatus } = pr;
  if (reviewDecision === "CHANGES_REQUESTED") return { number, url, kind: "changes", label: "Changes requested" };
  if (isDraft) return { number, url, kind: "waiting", label: "Draft" };
  if (reviewDecision === "REVIEW_REQUIRED") return { number, url, kind: "waiting", label: "Review required" };
  if (mergeable === "MERGEABLE" && mergeStateStatus === "CLEAN") return { number, url, kind: "ready", label: "Ready to merge" };
  const reason = {
    BEHIND: "Behind the base branch", BLOCKED: "Merge blocked", DIRTY: "Merge conflicts",
    UNSTABLE: "Checks not passing", UNKNOWN: "GitHub is computing mergeability",
  }[mergeStateStatus];
  return { number, url, kind: "waiting", label: reason ?? "Not ready to merge" };
}

// null: published with no matching PR, or not a GitHub remote. Errors are
// distinct from a confirmed missing branch so an outage never looks unpushed.
export async function pullBadge(exec, { cwd, on, branch }) {
  const opts = { cwd, on, timeout: 3000 };
  const remote = await exec("git", ["remote", "get-url", "origin"], opts);
  if (remote.code === 2) return { kind: "unpublished", label: "No Git remote named origin" };
  if (remote.code !== 0) throw new Error("Could not read origin");
  const origin = await githubRemote(exec, remote.stdout.trim(), on);
  if (!origin) return null;
  const [owner, repo] = origin.repo.split("/");
  const ref = `refs/heads/${branch}`;
  const result = await graphql(exec, on, origin.host, ["-f", `owner=${owner}`, "-f", `repo=${repo}`, "-f", `branch=${branch}`, "-f", `ref=${ref}`]);
  if (!result) throw new Error("GitHub repository unavailable");
  const matches = [result, result.parent].flatMap(repo => repo?.pullRequests.nodes ?? [])
    .filter(pr => pr.headRefName === branch && pr.headRepository?.nameWithOwner === result.nameWithOwner);
  const latest = (prs) => prs.reduce((a, b) => !a || b.createdAt > a.createdAt ? b : a, null);
  const open = latest(matches.filter(pr => pr.state === "OPEN"));
  if (open) return openBadge(open);

  // Do not attach an old PR to a branch name that has since been reused.
  // Compare to the local ref, not HEAD, in case the branch changes mid-request.
  const pr = latest(matches);
  if (pr) {
    const same = await exec("git", ["merge-base", "--is-ancestor", pr.headRefOid, ref], opts);
    if (same.code === 0) return pr.state === "MERGED"
      ? { number: pr.number, kind: "merged", label: "Merged" }
      : { number: pr.number, kind: "closed", label: "Closed without merging" };
  }
  return result.ref ? null : { kind: "unpublished", label: "Branch not on origin" };
}
