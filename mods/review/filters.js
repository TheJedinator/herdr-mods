// The panel's filter box: `gh search prs` qualifiers go to GitHub, other words filter the
// list locally. Both GitHub's search syntax (`status:success`) and gh's flag names
// (`checks:success`) work; gh names are rewritten to GitHub syntax before the search.

// GitHub's pull request search qualifiers.
const NATIVE = new Set([
  "archived", "assignee", "author", "base", "closed", "commenter", "comments", "created", "draft", "head", "in",
  "interactions", "involves", "is", "label", "language", "linked", "mentions", "merged", "milestone", "no", "org",
  "project", "reactions", "repo", "review", "review-requested", "reviewed-by", "sort", "state", "status", "team",
  "team-review-requested", "updated", "user", "user-review-requested",
]);

const bool = (v) => v !== "false";

// gh flag names that differ from GitHub's syntax -> the GitHub qualifier.
const ALIASES = {
  app: (v) => `author:app/${v}`,
  checks: (v) => `status:${v}`,
  "merged-at": (v) => `merged:${v}`,
  match: (v) => `in:${v}`,
  owner: (v) => `user:${v}`,
  visibility: (v) => `is:${v}`,
  locked: (v) => (bool(v) ? "is:locked" : "is:unlocked"),
  "no-assignee": (v) => (bool(v) ? "no:assignee" : ""),
  "no-label": (v) => (bool(v) ? "no:label" : ""),
  "no-milestone": (v) => (bool(v) ? "no:milestone" : ""),
  "no-project": (v) => (bool(v) ? "no:project" : ""),
};

// `merged:true|false` is gh's flag; `merged:<date>` is GitHub's.
const MERGED = { true: "is:merged", false: "is:unmerged" };

const TOKEN = /(-?)([a-z-]+):("[^"]*"|\S+)/y;

// Splits the box into tokens, keeping quoted values together.
function tokens(text) {
  return text.match(/\S*"[^"]*"\S*|\S+/g) ?? [];
}

function qualifier(tok) {
  TOKEN.lastIndex = 0;
  const m = TOKEN.exec(tok);
  if (!m || TOKEN.lastIndex !== tok.length) return null;
  const [, neg, key, value] = m;
  return NATIVE.has(key) || key in ALIASES ? { neg, key, value } : null;
}

// -> { quals: ["author:alice", …] in GitHub syntax, words: "plain text" }
export function parse(text) {
  const quals = [], words = [];
  for (const tok of tokens(text)) {
    const q = qualifier(tok);
    if (!q) { words.push(tok); continue; }
    const plain = q.value.replace(/^"|"$/g, "");
    let out = `${q.key}:${q.value}`;
    if (q.key in ALIASES) out = ALIASES[q.key](plain);
    else if (q.key === "merged" && plain in MERGED) out = MERGED[plain];
    if (out) quals.push(q.neg + out);
  }
  return { quals, words: words.join(" ") };
}

// The GitHub search for `quals`, scoped to `scope` ("repo:o/n" or "org:x") unless the
// qualifiers name their own. Open, unarchived and newest-first unless they say otherwise.
// `state:all` (gh pr list's word) drops the open default.
export function searchQuery(quals, scope) {
  const has = (re) => quals.some((q) => re.test(q));
  const q = quals.filter((x) => x !== "state:all");
  if (!has(/^-?(is:(open|closed|merged|unmerged)|state:)/)) q.push("is:open");
  if (!has(/^-?archived:/)) q.push("archived:false");
  if (!has(/^-?(repo|org|user):/)) q.push(scope);
  if (!has(/^sort:/)) q.push("sort:updated-desc");
  return ["is:pr", ...q].join(" ");
}

// ---- pickers: each one owns some qualifier keys and rewrites them in the box ----

// Whether `tok` is a qualifier `owns` covers: by key ("review") or key and value ("is:merged").
function owned(tok, owns) {
  const q = qualifier(tok);
  return Boolean(q) && (owns.includes(q.key) || owns.includes(`${q.key}:${q.value}`));
}

// The box text with every qualifier `owns` covers removed, and `add` appended.
export function rewrite(text, owns, add = []) {
  return [...tokens(text).filter((t) => !owned(t, owns)), ...add].join(" ").trim() + " ";
}

// Single choice: one value of one key ("State", "Review", "Checks", "Draft").
// `owns` lists every key (or "is:value") the picker replaces.
export const PICKERS = [
  { id: "state", label: "State", owns: ["state", "is:open", "is:closed", "is:merged", "is:unmerged"],
    options: [["Open", null], ["Closed", "state:closed"], ["Merged", "is:merged"], ["Any", "state:all"]] },
  { id: "review", label: "Review", owns: ["review"],
    options: [["Any", null], ["None", "review:none"], ["Required", "review:required"], ["Approved", "review:approved"], ["Changes requested", "review:changes_requested"]] },
  { id: "checks", label: "Checks", owns: ["checks", "status"],
    options: [["Any", null], ["Passing", "checks:success"], ["Failing", "checks:failure"], ["Pending", "checks:pending"]] },
  { id: "draft", label: "Draft", owns: ["draft"],
    options: [["Any", null], ["Drafts", "draft:true"], ["Ready", "draft:false"]] },
];

// Toggles: "me" qualifiers that can combine.
export const PEOPLE = [
  ["Review requested", "review-requested:@me"], ["Author", "author:@me"], ["Assignee", "assignee:@me"],
  ["Involves", "involves:@me"], ["Mentions", "mentions:@me"], ["Reviewed by", "reviewed-by:@me"], ["Commenter", "commenter:@me"],
];

const tokenSet = (text) => new Set(tokens(text));

// The option of `picker` the box selects now (its label), or null for the default.
export function picked(text, picker) {
  const set = tokenSet(text);
  const hit = picker.options.find(([, tok]) => tok && set.has(tok));
  if (hit) return hit[0];
  return tokens(text).find((t) => owned(t, picker.owns)) ?? null;
}

export const hasToken = (text, tok) => tokenSet(text).has(tok);

export function toggle(text, tok) {
  const list = tokens(text);
  return (list.includes(tok) ? list.filter((t) => t !== tok) : [...list, tok]).join(" ").trim() + " ";
}
