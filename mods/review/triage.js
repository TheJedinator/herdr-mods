// Review requests by what they ask of me. The open groups are the ones worth reading now;
// the folded ones only count, because a team request reaches everyone the code owners name.
const BIG_LINES = 1000;
export const tooBig = (r) => (r.add ?? 0) + (r.del ?? 0) > BIG_LINES;

export const BUCKETS = [
  { key: "again", label: "Back to you", hint: "New commits since your review" },
  { key: "you", label: "Asked of you", hint: "Requested from you by name" },
  { key: "team", label: "Teammates", hint: "Written by your team" },
  { key: "owners", label: "Code owners", hint: "Other teams' changes to code your team owns", folded: true },
  { key: "waiting", label: "Waiting on author", hint: "You reviewed; nothing new since", folded: true },
  { key: "failing", label: "Failing checks", hint: "Not ready for review", folded: true },
  { key: "approved", label: "Already approved", hint: "Someone approved it", folded: true },
  { key: "big", label: "Too big", hint: "Over 1,000 changed lines: needs a reason or is mechanical", folded: true },
  { key: "drafts", label: "Drafts", folded: true },
  { key: "bots", label: "Bots", hint: "Dependency and automation updates", folded: true },
];

// `members`: lowercase logins of the configured teams, or null when unknown (no split then).
export function bucket(r, members) {
  if (r.bot) return "bots";
  if (r.draft) return "drafts";
  if (tooBig(r)) return "big";
  if (r.ci === "failed" && r.why !== "you") return "failing";
  if (r.reviewedAt) return r.pushedAt > r.reviewedAt ? "again" : "waiting";
  if (r.why === "you") return "you";
  if (r.approved) return "approved";
  if (!members || members.has(r.author.toLowerCase())) return "team";
  return "owners";
}

// -> [{ key, label, hint, folded, rows }] in BUCKETS order, empty ones left out.
export function triage(rows, members) {
  const by = new Map(BUCKETS.map((b) => [b.key, []]));
  for (const r of rows) by.get(bucket(r, members)).push(r);
  return BUCKETS.map((b) => ({ ...b, folded: Boolean(b.folded), rows: by.get(b.key) })).filter((g) => g.rows.length);
}

// How many requests sit in the open groups: the count the segment shows.
export const waitingOnMe = (rows, members) => rows.filter((r) => !BUCKETS.find((b) => b.key === bucket(r, members)).folded).length;
