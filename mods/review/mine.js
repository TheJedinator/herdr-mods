import { graphql as gql } from "./hosting.js";

// My authored PRs across repos, on github.com through the local gh.
const graphql = (query, vars, hidden) => gql(null, query, vars, hidden);

const PAGE = "pageInfo { hasNextPage endCursor }";
const STATUS = `id state headRefOid baseRefName isDraft isInMergeQueue isMergeQueueEnabled mergeable mergeStateStatus reviewDecision
  reviewRequests(first: 1) { totalCount } autoMergeRequest { enabledAt }
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }`;

function status(p) {
  const commit = p.commits.nodes[0]?.commit;
  const ci = commit?.statusCheckRollup?.state;
  const failed = ci === "FAILURE" || ci === "ERROR";
  const changesRequested = p.reviewDecision === "CHANGES_REQUESTED";
  const approved = p.reviewDecision === "APPROVED";
  const needsAuthor = failed || changesRequested || p.isDraft || p.mergeable === 'CONFLICTING' || ['DIRTY', 'BEHIND'].includes(p.mergeStateStatus);
  const state = (status, tone, ready = false) => ({ status, tone, ready, failed, changesRequested, needsAuthor });
  if (p.state === "MERGED") return state("Merged", "purple");
  if (p.state !== "OPEN") return state("Closed", "muted");
  if (failed || changesRequested) return state([failed && "Failing CI", changesRequested && "Changes requested"].filter(Boolean).join(" · "), "red");
  if (p.isDraft) return state("Draft", "muted");
  if (p.isInMergeQueue) return state("In merge queue", "green");
  if (p.reviewDecision === "REVIEW_REQUIRED" || (!approved && p.reviewRequests.totalCount)) return state("Waiting for review", "blue");
  const reason = ci === "PENDING" || ci === "EXPECTED" ? "Checks pending"
    : p.mergeable === "CONFLICTING" ? "Merge conflicts"
    : ({ BEHIND: "Behind base branch", BLOCKED: "Merge blocked", DIRTY: "Merge conflicts", UNSTABLE: "Checks not passing" })[p.mergeStateStatus];
  if (reason) return state(approved ? `Approved · ${reason}` : reason, approved ? "green" : "blue");
  if (p.headRefOid && commit?.oid === p.headRefOid && (!ci || ci === "SUCCESS") && p.mergeable === "MERGEABLE" && ["CLEAN", "HAS_HOOKS"].includes(p.mergeStateStatus)) {
    return state(p.isMergeQueueEnabled ? "Ready for merge queue" : "Ready to merge", "green", true);
  }
  return state(approved ? "Approved · Merge status unknown" : "Merge status unknown", "muted");
}

const connection = (field, fields, args = "first: 20") => `${field}(${args}) { ${PAGE} nodes { ${fields} } }`;
const comments = "createdAt viewerDidAuthor lastEditedAt";
const reviews = `submittedAt state ${comments} author { login } commit { oid }`;
const replies = `state ${comments}`;
const reviewThreads = `id isResolved ${connection("comments", replies)}`;
const feedbackSelection = connection("comments", comments) + connection("reviews", reviews) + connection("reviewThreads", reviewThreads);

// Most PRs fit in the inline page. Follow overflow cursors on their own parent node, never the PR list's cursor.
async function all(parent, type, field, fields) {
  let page = parent[field];
  const nodes = (page.nodes ?? []).filter(Boolean);
  while (page.pageInfo.hasNextPage) {
    const query = `query More($id: ID!, $after: String!) { node(id: $id) { ... on ${type} { ${connection(field, fields, "first: 100, after: $after")} } } }`;
    page = (await graphql(query, { id: parent.id, after: page.pageInfo.endCursor })).node[field];
    nodes.push(...(page.nodes ?? []).filter(Boolean));
  }
  return nodes;
}

async function feedback(p, compassLogin) {
  let compass = compassLogin ? false : null, unresolved = 0, activity = null;
  function record(c, at) {
    if (!c.viewerDidAuthor) {
      const time = c.lastEditedAt > at ? c.lastEditedAt : at;
      if (!activity || time > activity) activity = time;
    }
  }
  for (const c of await all(p, "PullRequest", "comments", comments)) record(c, c.createdAt);
  for (const r of await all(p, "PullRequest", "reviews", reviews)) {
    if (!r.submittedAt || r.state === "PENDING") continue;
    if (compassLogin && r.author?.login.toLowerCase() === compassLogin && r.commit?.oid === p.headRefOid) compass = true;
    record(r, r.submittedAt);
  }
  let theirs = 0;
  for (const t of await all(p, "PullRequest", "reviewThreads", reviewThreads)) {
    if (!t.isResolved) unresolved++;
    let last = null;
    for (const c of await all(t, "PullRequestReviewThread", "comments", replies)) {
      if (c.state === "PENDING") continue;
      record(c, c.createdAt);
      if (!last || c.createdAt >= last.createdAt) last = c;
    }
    // My reply was the last word: the reviewer owes the next move, not me.
    if (!t.isResolved && last && !last.viewerDidAuthor) theirs++;
  }
  return { compass, unresolved, unanswered: theirs, activity };
}

// The failing checks by name, for the row: the rollup's state alone says only "failing".
const FAILING = `checkRuns: commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { __typename
  ... on CheckRun { name conclusion } ... on StatusContext { context state } } } } } } }`;
const BAD = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
export const failingChecks = (p) => (p.checkRuns?.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [])
  .filter((c) => BAD.has(c.conclusion ?? c.state)).map((c) => c.name ?? c.context);

const FIELDS = `${STATUS} ${FAILING} baseRefOid url number title createdAt updatedAt additions deletions changedFiles headRefName headRepository { nameWithOwner } repository { nameWithOwner } ${feedbackSelection}`;
const OPEN = connection("pullRequests", FIELDS, "states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }, first: 20, after: $after");

// Open PRs, then PRs merged in the last seven days.
// -> [{ url, repo, number, title, head, branch, headRepo, target, merged, updated, status…, compass, unresolved, unanswered, activity }]
export async function loadPRs(compassLogin, hidden = []) {
  const login = compassLogin?.trim().toLowerCase() || null;
  const since = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const merged = `is:pr author:@me is:merged merged:>=${since} sort:updated-desc`;
  const nodes = [];
  // shortcut: the 20 most recently updated merged PRs only; page the search if a week ever holds more.
  let data = await graphql(`query Mine($after: String, $merged: String!) { viewer { ${OPEN} }
    merged: search(query: $merged, type: ISSUE, first: 20) { nodes { ... on PullRequest { ${FIELDS} } } } }`, { merged }, hidden);
  const mergedNodes = (data.merged?.nodes ?? []).filter(p => p?.state === "MERGED");
  for (;;) {
    const page = data.viewer.pullRequests;
    nodes.push(...(page.nodes ?? []).filter(Boolean));
    if (!page.pageInfo.hasNextPage) break;
    data = await graphql(`query More($after: String) { viewer { ${OPEN} } }`, { after: page.pageInfo.endCursor }, hidden);
  }
  const rows = new Map();
  for (const p of [...nodes, ...mergedNodes]) if (!rows.has(p.url)) {
    rows.set(p.url, {
      url: p.url, repo: p.repository.nameWithOwner, number: p.number, title: p.title, head: p.headRefOid,
      branch: p.headRefName, headRepo: p.headRepository?.nameWithOwner ?? null, target: p.baseRefName, baseSha: p.baseRefOid, merged: p.state === "MERGED",
      updated: Date.parse(p.updatedAt), created: Date.parse(p.createdAt), add: p.additions, del: p.deletions, files: p.changedFiles,
      ...status(p), failing: failingChecks(p), autoMerge: Boolean(p.autoMergeRequest), ...await feedback(p, login),
    });
  }
  return [...rows.values()];
}

async function pull(pr, fields) {
  const [owner, name] = pr.repo.split("/");
  const query = `query Pull($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) { pullRequest(number: $number) { id url viewerDidAuthor ${fields} } } }`;
  const p = (await graphql(query, { owner, name, number: pr.number })).repository?.pullRequest;
  if (!p?.viewerDidAuthor || p.url !== pr.url) throw new Error("PR or signed-in account changed. Refresh.");
  return p;
}

export async function mergePR(pr) {
  const p = await pull(pr, `${STATUS} repository { viewerDefaultMergeMethod mergeCommitAllowed rebaseMergeAllowed squashMergeAllowed }`);
  if (!pr.head || p.headRefOid !== pr.head || p.baseRefName !== pr.target) throw new Error("PR head or target branch changed. Refresh and confirm the new revision.");
  const fresh = status(p);
  if (!fresh.ready) throw new Error(`Cannot merge: ${fresh.status}.`);
  const vars = { id: p.id, head: pr.head };
  if (p.isMergeQueueEnabled) {
    const data = await graphql(`mutation Enqueue($id: ID!, $head: GitObjectID!) {
      enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) { mergeQueueEntry { id } } }`, vars);
    if (!data.enqueuePullRequest?.mergeQueueEntry) throw new Error("GitHub did not confirm a queue entry. Refresh.");
    return `Queued ${pr.repo}#${pr.number} for merge`;
  }
  const r = p.repository;
  const methods = { MERGE: r.mergeCommitAllowed, SQUASH: r.squashMergeAllowed, REBASE: r.rebaseMergeAllowed };
  const method = methods[r.viewerDefaultMergeMethod] ? r.viewerDefaultMergeMethod : Object.keys(methods).find(m => methods[m]);
  if (!method) throw new Error("The repository has no enabled merge method.");
  const data = await graphql(`mutation Merge($id: ID!, $head: GitObjectID!, $method: PullRequestMergeMethod!) {
    mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head, mergeMethod: $method }) { pullRequest { merged } } }`, { ...vars, method });
  if (!data.mergePullRequest?.pullRequest?.merged) throw new Error("GitHub did not confirm the merge. Refresh.");
  return `Merged ${pr.repo}#${pr.number}`;
}

// Turns auto-merge on or off for my PR, at the head I confirmed. On: GitHub merges with the
// repository's default method once checks and reviews allow it.
export async function setAutoMerge(pr, on) {
  const p = await pull(pr, `${STATUS} repository { viewerDefaultMergeMethod mergeCommitAllowed rebaseMergeAllowed squashMergeAllowed autoMergeAllowed }`);
  if (p.state !== "OPEN") throw new Error("The PR is no longer open.");
  if (!on) {
    if (!p.autoMergeRequest) return "Auto-merge is already off";
    await graphql(`mutation Off($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { pullRequest { id } } }`, { id: p.id });
    return "Auto-merge off";
  }
  if (!pr.head || p.headRefOid !== pr.head) throw new Error("PR head changed. Refresh and confirm the new revision.");
  const r = p.repository;
  if (!r.autoMergeAllowed) throw new Error("This repository does not allow auto-merge.");
  const methods = { MERGE: r.mergeCommitAllowed, SQUASH: r.squashMergeAllowed, REBASE: r.rebaseMergeAllowed };
  const method = methods[r.viewerDefaultMergeMethod] ? r.viewerDefaultMergeMethod : Object.keys(methods).find(m => methods[m]);
  if (!method) throw new Error("The repository has no enabled merge method.");
  await graphql(`mutation On($id: ID!, $head: GitObjectID!, $method: PullRequestMergeMethod!) {
    enablePullRequestAutoMerge(input: { pullRequestId: $id, expectedHeadOid: $head, mergeMethod: $method }) { pullRequest { id } } }`,
    { id: p.id, head: pr.head, method });
  return `Auto-merge on: ${method.toLowerCase()} when ready`;
}

// ---- one PR's state for its tab (any author, any host) ----

const CHECK = { SUCCESS: "success", NEUTRAL: "success", SKIPPED: "skipped", FAILURE: "failed", ERROR: "failed", TIMED_OUT: "failed",
  CANCELLED: "failed", ACTION_REQUIRED: "failed", STARTUP_FAILURE: "failed", STALE: "pending", PENDING: "running", EXPECTED: "pending" };

// -> { id, mine, open, merged, draft, behind, head, status…, reviewers[{ login, state }], checks[{ name, state, url, run }],
//      fork, headRepo, branch, branchRef }
export async function prState(repo, n) {
  const [owner, name] = repo.repo.split("/");
  // shortcut: the first 100 checks and 30 reviewers; page them if a PR ever has more.
  const d = await gql(repo, `query PRState($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) {
    pullRequest(number: $n) { ${STATUS} viewerDidAuthor isCrossRepository repository { autoMergeAllowed } headRefName headRepository { nameWithOwner } headRef { id target { oid } }
      requested: reviewRequests(first: 30) { nodes { requestedReviewer { ... on User { login } ... on Bot { login } ... on Team { slug organization { login } } } } }
      latestReviews(first: 30) { nodes { state author { login } } }
      checks: commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { __typename
        ... on CheckRun { name status conclusion detailsUrl checkSuite { workflowRun { databaseId } } }
        ... on StatusContext { context state targetUrl } } } } } } } } } }`, { owner, name, n });
  const p = d.repository?.pullRequest;
  if (!p) throw new Error(`GitHub did not return ${repo.repo}#${n}.`);
  const reviewers = new Map();
  for (const r of p.latestReviews.nodes) if (r.author && r.state !== "PENDING") reviewers.set(r.author.login, r.state);
  for (const { requestedReviewer: x } of p.requested.nodes) {
    const who = x?.login ?? (x?.slug ? `${x.organization.login}/${x.slug}` : null);
    if (who) reviewers.set(who, "REQUESTED");
  }
  const contexts = p.checks.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
  const checks = contexts.map(c => c.__typename === "CheckRun"
    ? { name: c.name, url: c.detailsUrl, run: c.checkSuite?.workflowRun?.databaseId ?? null,
        state: c.status === "COMPLETED" ? CHECK[c.conclusion] ?? "pending" : c.status === "IN_PROGRESS" ? "running" : "pending" }
    : { name: c.context, url: c.targetUrl, run: null, state: CHECK[c.state] ?? "pending" });
  return {
    id: p.id, mine: p.viewerDidAuthor, open: p.state === "OPEN", merged: p.state === "MERGED", draft: p.isDraft,
    behind: p.mergeStateStatus === "BEHIND", head: p.headRefOid, ...status(p),
    autoMerge: Boolean(p.autoMergeRequest), canAutoMerge: Boolean(p.repository?.autoMergeAllowed) && !p.isMergeQueueEnabled,
    reviewers: [...reviewers].map(([login, state]) => ({ login, state })), checks,
    fork: p.isCrossRepository, headRepo: p.headRepository?.nameWithOwner ?? null, branch: p.headRefName,
    // The branch can go only while it still points at the PR's head: nothing was pushed after.
    branchRef: p.headRef && p.headRef.target?.oid === p.headRefOid ? p.headRef.id : null,
  };
}

// Merges the base branch into the PR branch on GitHub, only if the head is still `head`.
export async function updateBranch(repo, id, head) {
  await gql(repo, `mutation Update($id: ID!, $head: GitObjectID!) {
    updatePullRequestBranch(input: { pullRequestId: $id, expectedHeadOid: $head }) { pullRequest { id } } }`, { id, head });
}

export async function setDraft(repo, id, draft) {
  const op = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
  await gql(repo, `mutation Draft($id: ID!) { ${op}(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`, { id });
}

export async function deleteBranch(repo, refId) {
  await gql(repo, `mutation DeleteRef($id: ID!) { deleteRef(input: { refId: $id }) { clientMutationId } }`, { id: refId });
}
