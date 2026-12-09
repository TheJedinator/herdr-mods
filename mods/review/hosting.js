import { cli } from "./lib.js";
import { searchQuery } from "./filters.js";

// Every GitHub call, through the signed-in gh CLI. A repo is { host, repo: "owner/name", on }.

const gh = (repo, args, write = false) => cli("gh", args, { on: repo?.on ?? null, write });
const ghApi = (repo, path, args = [], write = false) => gh(repo, ["api", "--hostname", repo?.host ?? "github.com", ...args, path], write);
const ghR = (repo) => ["-R", `${repo.host}/${repo.repo}`];

export async function graphql(repo, query, vars = {}) {
  const args = ["-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  const out = JSON.parse(await ghApi(repo, "graphql", args, /^\s*mutation\b/.test(query)));
  if (out.errors?.length) throw new Error(out.errors.map((e) => e.message).join("; "));
  return out.data;
}

async function ghList(repo, path) {
  return JSON.parse(await ghApi(repo, path, ["--paginate", "--slurp"])).flat();
}

// Sends a JSON body on stdin (works on another machine too: no temp file).
async function send(repo, method, path, payload) {
  const script = 'export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"; printf "%s" "$1" | gh api --hostname "$2" -X "$3" -H "Content-Type: application/json" --input - "$4"';
  return cli("sh", ["-c", script, "sh", JSON.stringify(payload), repo.host, method, path], { on: repo.on });
}

let me = null;
export async function viewer(repo) {
  me ??= (await ghApi(repo, "user", ["--jq", ".login"])).trim();
  return me;
}

const CI = {
  SUCCESS: "success", FAILURE: "failed", ERROR: "failed", PENDING: "running", EXPECTED: "pending",
};

// ---- the queue: open PRs that ask for my review ----
//
// A request counts when it names me or a configured team. Search the current repository,
// or the configured organization outside a repository. Newest activity first.
// -> [{ repo, number, title, author, draft, updated, url, branch, target, fork, ci, unresolved, why }]
const ROW = `... on PullRequest { number title isDraft createdAt updatedAt url headRefName baseRefName headRefOid baseRefOid isCrossRepository
  additions deletions changedFiles
  author { login } repository { nameWithOwner }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  reviewThreads(first: 100) { nodes { isResolved } } }`;

export async function queue(repo, { org, teams }) {
  if (!repo && !org) return [];
  const scope = repo ? `repo:${repo.repo}` : `org:${org}`;
  const searches = [["you", "user-review-requested:@me"], ...teams.map((t) => [t.split("/").pop(), `team-review-requested:${t}`])];
  const fields = searches.map(([, q], i) =>
    `s${i}: search(query: ${JSON.stringify(`is:pr is:open archived:false ${q} ${scope} sort:updated-desc`)}, type: ISSUE, first: 100) { nodes { ${ROW} } }`);
  const data = await graphql(repo, `query { ${fields.join("\n")} }`);
  const rows = new Map();
  searches.forEach(([why], i) => {
    for (const p of data[`s${i}`]?.nodes ?? []) {
      if (!p?.number) continue;
      const key = `${p.repository.nameWithOwner}#${p.number}`;
      const had = rows.get(key);
      if (had) { if (why === "you") had.why = "you"; continue; }
      rows.set(key, row(p, why));
    }
  });
  return [...rows.values()].sort((a, b) => b.updated - a.updated);
}

function row(p, why) {
  return {
    repo: p.repository.nameWithOwner, number: p.number, title: p.title, author: p.author?.login ?? "",
    draft: p.isDraft, updated: Date.parse(p.updatedAt), url: p.url, branch: p.headRefName, target: p.baseRefName, head: p.headRefOid, baseSha: p.baseRefOid,
    created: Date.parse(p.createdAt), add: p.additions, del: p.deletions, files: p.changedFiles,
    fork: Boolean(p.isCrossRepository), ci: CI[p.commits.nodes[0]?.commit?.statusCheckRollup?.state] ?? null,
    unresolved: p.reviewThreads.nodes.filter((t) => !t.isResolved).length, why,
  };
}

// Any PRs matching `quals`, in `repo` or the configured organization.
// Rows come in the search's order and have why: null.
export async function search(repo, quals, { org }) {
  if (!repo && !org) return [];
  const q = searchQuery(quals, repo ? `repo:${repo.repo}` : `org:${org}`);
  const data = await graphql(repo, `query($q: String!) { search(query: $q, type: ISSUE, first: 100) { nodes { ${ROW} } } }`, { q });
  return (data.search?.nodes ?? []).filter((p) => p?.number).map((p) => row(p, null));
}

// ---- one PR ----

const THREADS = `query($owner: String!, $name: String!, $n: Int!, $after: String) { repository(owner: $owner, name: $name) {
  pullRequest(number: $n) { reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor }
    nodes { id path line originalLine diffSide isResolved isOutdated
      comments(first: 100) { nodes { author { login } body createdAt url } } } } } } }`;

async function reviewThreads(repo, n) {
  const [owner, name] = repo.repo.split("/");
  const out = [];
  for (let after = null; ;) {
    const d = await graphql(repo, THREADS, { owner, name, n, ...(after ? { after } : {}) });
    const page = d.repository.pullRequest.reviewThreads;
    out.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  return out.map((t) => ({
    id: t.id, inline: true, path: t.path, line: t.line ?? t.originalLine ?? null, side: t.diffSide === "LEFT" ? "old" : "new", url: t.comments.nodes[0]?.url ?? null,
    resolvable: true, resolved: t.isResolved, outdated: t.isOutdated,
    notes: t.comments.nodes.map((c) => ({ author: c.author?.login ?? "ghost", body: c.body ?? "", at: Date.parse(c.createdAt) })),
  }));
}

// -> { title, description, state, draft, author, mine, updated, approvedBy[], approvedByMe, canApprove, commits[], threads[] }
// threads: inline review threads (resolvable) and general comments / review bodies (general: true).
export async function detail(repo, n) {
  const [pr, login, inline] = await Promise.all([
    gh(repo, ["pr", "view", String(n), ...ghR(repo), "--json", "title,body,author,state,isDraft,updatedAt,latestReviews,comments,commits,reviews"]).then(JSON.parse),
    viewer(repo).catch(() => ""),
    reviewThreads(repo, n),
  ]);
  const approvedBy = (pr.latestReviews ?? []).filter((r) => r.state === "APPROVED").map((r) => r.author?.login).filter(Boolean);
  const general = [
    ...(pr.comments ?? []).map((c) => ({ author: c.author?.login ?? "", body: c.body ?? "", at: Date.parse(c.createdAt), url: c.url })),
    ...(pr.reviews ?? []).filter((r) => r.body).map((r) => ({ author: r.author?.login ?? "", body: `**${r.state.toLowerCase().replace("_", " ")}**\n\n${r.body}`, at: Date.parse(r.submittedAt) })),
  ].map(({ url, ...x }, i) => ({ id: `c${i}`, inline: false, path: null, line: null, resolvable: false, resolved: false, notes: [x], general: true, url: url ?? null }));
  return {
    title: pr.title, description: pr.body ?? "", state: pr.state?.toLowerCase(), draft: Boolean(pr.isDraft), author: pr.author?.login ?? "",
    mine: Boolean(login) && pr.author?.login === login, updated: Date.parse(pr.updatedAt),
    approvedBy, approvedByMe: Boolean(login) && approvedBy.includes(login), canApprove: Boolean(login) && pr.author?.login !== login,
    commits: (pr.commits ?? []).map((c) => ({
      sha: c.oid.slice(0, 8), title: c.messageHeadline, author: c.authors?.[0]?.login || c.authors?.[0]?.name || "", at: Date.parse(c.committedDate),
    })),
    threads: [...general, ...inline].sort((a, b) => (a.notes[0]?.at ?? 0) - (b.notes[0]?.at ?? 0)),
  };
}

// The commits a line position is relative to. -> { base, start, head, baseRef }
export async function refs(repo, n) {
  const pr = JSON.parse(await ghApi(repo, `repos/${repo.repo}/pulls/${n}`));
  return { base: pr.base.sha, start: pr.base.sha, head: pr.head.sha, baseRef: pr.base.ref };
}

// The PR's files from the API, for when the code can't be fetched into a clone.
// -> [{ path, oldPath?, add, del, binary, patch }]
export async function files(repo, n) {
  const list = await ghList(repo, `repos/${repo.repo}/pulls/${n}/files?per_page=100`);
  return list.map((f) => ({
    path: f.filename, ...(f.previous_filename ? { oldPath: f.previous_filename } : {}),
    add: f.additions ?? 0, del: f.deletions ?? 0, binary: typeof f.patch !== "string", patch: f.patch ?? null,
  }));
}

export function approve(repo, n) {
  return gh(repo, ["pr", "review", String(n), ...ghR(repo), "--approve"], true);
}

// A reply in a thread; general comments have no threads, so they get a new comment.
export async function reply(repo, n, thread, body) {
  if (thread.general) return comment(repo, n, body);
  return graphql(repo, `mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) { comment { id } } }`,
    { id: thread.id, body });
}

export function comment(repo, n, body) {
  return gh(repo, ["pr", "comment", String(n), ...ghR(repo), "--body", body], true);
}

export function resolve(repo, _n, thread, resolved) {
  const op = resolved ? "resolveReviewThread" : "unresolveReviewThread";
  return graphql(repo, `mutation($id: ID!) { ${op}(input: { threadId: $id }) { thread { id } } }`, { id: thread.id });
}

// ---- line comments and reviews ----
//
// An anchor is a diff line as the review pane numbers it:
//   { path, oldPath?, kind: "+" | "-" | " ", old, new, start?: { kind, old, new } }

const side = (kind) => (kind === "-" ? "LEFT" : "RIGHT");
const lineOf = (a) => (a.kind === "-" ? a.old : a.new);

function lineCommentBody(a, body) {
  const c = { path: a.path, body, line: lineOf(a), side: side(a.kind) };
  if (a.start && (a.start.new ?? a.start.old) !== (a.new ?? a.old)) { c.start_line = lineOf(a.start); c.start_side = side(a.start.kind); }
  return c;
}

// Posts one comment on a line now.
export function lineComment(repo, n, r, a, body) {
  return send(repo, "POST", `repos/${repo.repo}/pulls/${n}/comments`, { ...lineCommentBody(a, body), commit_id: r.head });
}

// Pending comments stay in the pane (and shared state) until the review is submitted.
export const addDraft = async () => ({ id: `local-${Date.now()}`, local: true });
export const deleteDraft = async () => {};
export const updateDraft = async () => {};

// Submits the review: event is "COMMENT", "APPROVE" or "REQUEST_CHANGES".
export function submitReview(repo, n, r, drafts, body, event) {
  const payload = { commit_id: r.head, event, comments: drafts.map((d) => lineCommentBody(d.anchor, d.body)) };
  if (body) payload.body = body;
  return send(repo, "POST", `repos/${repo.repo}/pulls/${n}/reviews`, payload);
}

// ---- checks and reviewers ----

// Re-runs the failed jobs of each GitHub Actions run.
export async function rerunFailed(repo, runs) {
  for (const id of runs) await gh(repo, ["run", "rerun", String(id), "--failed", ...ghR(repo)], true);
}

// Asks a reviewer again: a login, or "org/team" for a team.
export function requestReviewer(repo, n, who) {
  const [org, team] = who.split("/");
  return send(repo, "POST", `repos/${repo.repo}/pulls/${n}/requested_reviewers`, team ? { team_reviewers: [team] } : { reviewers: [org] });
}

// A shell command that shows a GitHub Actions job's log in a terminal.
export function jobLogArgv(repo, job) {
  return ["sh", "-c", `gh run view --job ${job} --log -R ${repo.host}/${repo.repo} | less -R`];
}
