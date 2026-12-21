import { cli } from "./lib.js";
import { searchQuery } from "./filters.js";

// Every GitHub call, through the signed-in gh CLI. A repo is { host, repo: "owner/name", on }.

const gh = (repo, args, write = false, partial = false) => cli("gh", args, { on: repo?.on ?? null, write, partial });
const ghApi = (repo, path, args = [], write = false, partial = false) => gh(repo, ["api", "--hostname", repo?.host ?? "github.com", ...args, path], write, partial);
const ghR = (repo) => ["-R", `${repo.host}/${repo.repo}`];

// A GitHub error names what it blocked. It arrives beside usable data when only part of a
// query was refused (a repo behind an IP allow list) and gh then exits non-zero, so the
// raw answer must never become the error text. `hidden` collects those messages.
export async function graphql(repo, query, vars = {}, hidden = null) {
  const args = ["-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  const raw = await ghApi(repo, "graphql", args, /^\s*mutation\b/.test(query), true);
  let out;
  try { out = JSON.parse(raw); } catch { throw new Error(raw.trim().slice(0, 500) || "gh returned no JSON"); }
  const errors = out.errors ?? [];
  const messages = errors.map((e) => e.message);
  if (!out.data) throw new Error(messages.join("; ") || "GitHub returned no data");
  if (/^\s*mutation\b/.test(query) && messages.length) throw new Error(messages.join("; "));
  hidden?.push(...messages);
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
// -> [{ repo, number, title, author, bot, draft, approved, reviewedAt, pushedAt, updated, url, branch, target, fork, ci, unresolved, why }]
const ROW = `... on PullRequest { number title isDraft createdAt updatedAt url headRefName baseRefName headRefOid baseRefOid isCrossRepository
  additions deletions changedFiles reviewDecision
  author { login __typename } repository { nameWithOwner }
  mine: reviews(author: $me, last: 1) { nodes { submittedAt } }
  commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }
  reviewThreads(first: 100) { nodes { isResolved } } }`;

export async function queue(repo, { org, teams }) {
  if (!repo && !org) return [];
  const scope = repo ? `repo:${repo.repo}` : `org:${org}`;
  const searches = [["you", "user-review-requested:@me"], ...teams.map((t) => [t.split("/").pop(), `team-review-requested:${t}`])];
  const fields = searches.map(([, q], i) =>
    `s${i}: search(query: ${JSON.stringify(`is:pr is:open archived:false ${q} ${scope} sort:updated-desc`)}, type: ISSUE, first: 100) { nodes { ${ROW} } }`);
  const me = await viewer(repo);
  const data = await graphql(repo, `query($me: String!) { ${fields.join("\n")} }`, { me });
  const rows = new Map();
  searches.forEach(([why], i) => {
    for (const p of data[`s${i}`]?.nodes ?? []) {
      // A team request on my own PR still names my team; it is not mine to review.
      if (!p?.number || p.author?.login?.toLowerCase() === me.toLowerCase()) continue;
      const key = `${p.repository.nameWithOwner}#${p.number}`;
      const had = rows.get(key);
      if (had) { if (why === "you") had.why = "you"; continue; }
      rows.set(key, row(p, why));
    }
  });
  return [...rows.values()].sort((a, b) => b.updated - a.updated);
}

const BOT = /\[bot\]$|^(dependabot|renovate)\b/i;

function row(p, why) {
  const commit = p.commits.nodes[0]?.commit;
  return {
    repo: p.repository.nameWithOwner, number: p.number, title: p.title, author: p.author?.login ?? "",
    bot: p.author?.__typename === "Bot" || BOT.test(p.author?.login ?? ""), approved: p.reviewDecision === "APPROVED",
    reviewedAt: Date.parse(p.mine?.nodes[0]?.submittedAt) || null, pushedAt: Date.parse(commit?.committedDate) || null,
    draft: p.isDraft, updated: Date.parse(p.updatedAt), url: p.url, branch: p.headRefName, target: p.baseRefName, head: p.headRefOid, baseSha: p.baseRefOid,
    created: Date.parse(p.createdAt), add: p.additions, del: p.deletions, files: p.changedFiles,
    fork: Boolean(p.isCrossRepository), ci: CI[commit?.statusCheckRollup?.state] ?? null,
    unresolved: p.reviewThreads.nodes.filter((t) => !t.isResolved).length, why,
  };
}

// The lowercase logins of the configured teams' members, or null when GitHub won't say.
// Kept for a day: membership changes rarely and the queue reloads every minute.
export async function teamMembers(repo, teams) {
  if (!teams.length) return null;
  const key = `review.members:${teams.join(",")}`;
  try {
    const kept = JSON.parse(localStorage.getItem(key) ?? "null");
    if (kept && Date.now() - kept.at < 86400000) return new Set(kept.logins);
  } catch {}
  try {
    const logins = [];
    for (const t of teams) {
      const [org, slug] = t.split("/");
      logins.push(...(await ghList(repo, `orgs/${org}/teams/${slug}/members?per_page=100`)).map((m) => m.login.toLowerCase()));
    }
    localStorage.setItem(key, JSON.stringify({ at: Date.now(), logins }));
    return new Set(logins);
  } catch { return null; }
}

// Any PRs matching `quals`, in `repo` or the configured organization.
// Rows come in the search's order and have why: null.
export async function search(repo, quals, { org }) {
  if (!repo && !org) return [];
  const q = searchQuery(quals, repo ? `repo:${repo.repo}` : `org:${org}`);
  const data = await graphql(repo, `query($q: String!, $me: String!) { search(query: $q, type: ISSUE, first: 100) { nodes { ${ROW} } } }`, { q, me: await viewer(repo) });
  return (data.search?.nodes ?? []).filter((p) => p?.number).map((p) => row(p, null));
}

// ---- one PR ----

const THREADS = `query($owner: String!, $name: String!, $n: Int!, $after: String) { repository(owner: $owner, name: $name) {
  pullRequest(number: $n) { reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor }
    nodes { id path line originalLine diffSide isResolved isOutdated
      comments(first: 100) { pageInfo { hasNextPage endCursor } nodes { author { login } body createdAt lastEditedAt url } } } } } } }`;

const REPLIES = `query($id: ID!, $after: String) { node(id: $id) { ... on PullRequestReviewThread {
  comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { author { login } body createdAt lastEditedAt url } } } } }`;

// The pull request itself: description, reviews and general comments, with the edit time
// Mine's unread mark uses. Commits come from local git, so this query needs none.
const PR = `query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) {
  pullRequest(number: $n) { id title body state isDraft updatedAt viewerDidAuthor author { login }
    latestReviews(first: 100) { nodes { state author { login } } }
    comments(first: 100) { pageInfo { hasNextPage endCursor } nodes { id body createdAt lastEditedAt url author { login } } }
    reviews(first: 100) { pageInfo { hasNextPage endCursor } nodes { id state body submittedAt lastEditedAt url author { login } } }
  } } }`;

const MORE = (field, nodes) => `query($id: ID!, $after: String) { node(id: $id) {
  ... on PullRequest { ${field}(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${nodes} } } } } }`;

// Every item of a connection, from its first page on. A refused item arrives as null.
async function every(repo, prId, field, nodes, page) {
  const out = (page.nodes ?? []).filter(Boolean);
  while (page.pageInfo.hasNextPage) {
    const d = await graphql(repo, MORE(field, nodes), { id: prId, after: page.pageInfo.endCursor });
    page = d.node[field];
    out.push(...(page.nodes ?? []).filter(Boolean));
  }
  return out;
}

async function conversation(repo, n) {
  const [owner, name] = repo.repo.split("/");
  const d = await graphql(repo, PR, { owner, name, n });
  const pr = d.repository?.pullRequest;
  if (!pr) throw new Error(`GitHub did not return ${repo.repo}#${n}.`);
  const [comments, reviews] = await Promise.all([
    every(repo, pr.id, "comments", "id body createdAt lastEditedAt url author { login }", pr.comments),
    every(repo, pr.id, "reviews", "id state body submittedAt lastEditedAt url author { login }", pr.reviews),
  ]);
  return { pr, comments, reviews };
}

const at = (created, edited) => Date.parse(created ?? edited ?? 0);

// A thread's notes, following the replies' pages: the first 100 are not the whole thread.
async function threadNotes(repo, id, page) {
  const nodes = (page.nodes ?? []).filter(Boolean);
  while (page.pageInfo.hasNextPage) {
    page = (await graphql(repo, REPLIES, { id, after: page.pageInfo.endCursor })).node.comments;
    nodes.push(...(page.nodes ?? []).filter(Boolean));
  }
  return nodes.map((c) => ({
    author: c.author?.login ?? "ghost", body: c.body ?? "", at: at(c.createdAt, c.lastEditedAt),
    ...(c.lastEditedAt ? { edited: Date.parse(c.lastEditedAt) } : {}),
  }));
}

async function reviewThreads(repo, n) {
  const [owner, name] = repo.repo.split("/");
  const out = [];
  for (let after = null; ;) {
    const d = await graphql(repo, THREADS, { owner, name, n, ...(after ? { after } : {}) });
    const page = d.repository.pullRequest.reviewThreads;
    out.push(...(page.nodes ?? []).filter(Boolean));
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  return Promise.all(out.map(async (t) => ({
    id: t.id, inline: true, path: t.path, line: t.line ?? t.originalLine ?? null, side: t.diffSide === "LEFT" ? "old" : "new", url: t.comments.nodes[0]?.url ?? null,
    resolvable: true, resolved: t.isResolved, outdated: t.isOutdated,
    notes: await threadNotes(repo, t.id, t.comments),
  })));
}

// -> { title, description, state, draft, author, mine, updated, approvedBy[], approvedByMe,
// canApprove, threads[] }. threads: inline review threads (resolvable) and general comments
// and reviews (general: true), the latter with a `decision` when they carry no text.
export async function detail(repo, n) {
  const [conv, login, inline] = await Promise.all([conversation(repo, n), viewer(repo).catch(() => ""), reviewThreads(repo, n)]);
  const { pr, comments, reviews } = conv;
  const latest = (pr.latestReviews?.nodes ?? []).filter((r) => r.state !== "PENDING");
  const approvedBy = latest.filter((r) => r.state === "APPROVED").map((r) => r.author?.login).filter(Boolean);
  const note = (who, body, created, editedAt, extra = {}) => ({
    author: who ?? "", body: body ?? "", at: at(created, editedAt), ...extra,
    ...(editedAt ? { edited: Date.parse(editedAt) } : {}),
  });
  const general = [
    ...comments.map((c) => ({ id: c.id, url: c.url ?? null, notes: [note(c.author?.login, c.body, c.createdAt, c.lastEditedAt)] })),
    ...reviews.filter((r) => r.submittedAt && r.state !== "PENDING" && (r.body?.trim() || r.state !== "COMMENTED")).map((r) => {
      const decision = r.state.toLowerCase().replace("_", " ");
      return { id: r.id, url: r.url ?? null, notes: [note(r.author?.login, r.body, r.submittedAt, r.lastEditedAt, { decision })] };
    }),
  ].map((g) => ({ ...g, inline: false, path: null, line: null, resolvable: false, resolved: false, general: true }));
  return {
    title: pr.title, description: pr.body ?? "", state: pr.state?.toLowerCase(), draft: Boolean(pr.isDraft), author: pr.author?.login ?? "",
    mine: Boolean(pr.viewerDidAuthor), updated: Date.parse(pr.updatedAt),
    approvedBy, approvedByMe: Boolean(login) && approvedBy.includes(login), canApprove: Boolean(login) && pr.author?.login !== login,
    threads: [...general, ...inline].sort((a, b) => (a.notes[0]?.at ?? 0) - (b.notes[0]?.at ?? 0)),
  };
}

// The commits a line position is relative to, plus the update that says activity moved.
// -> { base, start, head, baseRef, updated }
export async function refs(repo, n) {
  const pr = JSON.parse(await ghApi(repo, `repos/${repo.repo}/pulls/${n}`));
  return { base: pr.base.sha, start: pr.base.sha, head: pr.head.sha, baseRef: pr.base.ref, updated: Date.parse(pr.updated_at) };
}

// The PR's files from the API, for when the code can't be fetched into a clone.
// -> [{ path, oldPath?, add, del, binary, patch }]
export async function files(repo, n) {
  const list = await ghList(repo, `repos/${repo.repo}/pulls/${n}/files?per_page=100`);
  return list.map((f) => ({
    path: f.filename, ...(f.previous_filename ? { oldPath: f.previous_filename } : {}),
    sha: f.sha, add: f.additions ?? 0, del: f.deletions ?? 0, binary: typeof f.patch !== "string", patch: f.patch ?? null,
  }));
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
