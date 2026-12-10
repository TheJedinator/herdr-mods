// Pending review comments, by id. A poll replaces the array with fresh objects, so every
// lookup goes through the id: the one the comment was made with survives a reload.

export const newId = () => `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

// Why the review can't be finished now, or null. `blocked` is the load/stale-head reason
// already known to the pane; `detail` is the pull request as last read from GitHub.
export function cantFinish({ blocked, detail, event, drafts = [], summary = "", refsHead = null }) {
  if (blocked) return blocked;
  if (!detail) return "Loading the pull request…";
  if (detail.state && detail.state !== "open") {
    return detail.state === "merged" ? "This pull request is merged." : "This pull request is closed.";
  }
  if (event !== "COMMENT" && !detail.canApprove) return "You can't approve or request changes on your own pull request.";
  if (event === "APPROVE" && detail.approvedByMe) return "You already approved this pull request.";
  // A pending comment is a line number of the version it was written on.
  if (drafts.some((d) => d.head && refsHead && d.head !== refsHead)) return "Some pending comments were written on an older version: remove and redo them.";
  const body = String(summary ?? "").trim();
  if (event === "REQUEST_CHANGES" && !body) return "Requesting changes needs a summary.";
  if (event === "COMMENT" && !drafts.length && !body) return "Nothing to submit yet: add a comment or a summary.";
  return null;
}
