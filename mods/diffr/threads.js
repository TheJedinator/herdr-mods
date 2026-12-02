// Review threads, kept in <git dir>/diffr/threads.json so they outlive a
// submit and the agent can answer in them (`diffr reply <id> <text>`).
//   { version: 1, threads: [{ id, scope, path (null: General), whole, from, to, quote,
//     resolved, messages: [{ who: "you" | an agent's name, text, at, pending }] }] }
// A pending message is a draft the person hasn't submitted; a thread whose
// messages are all pending is a new comment.

export const FILE = "threads.json";

export function parse(text) {
  try {
    const data = JSON.parse(text ?? "");
    if (data && Array.isArray(data.threads)) return { version: 1, ...data };
  } catch {}
  return { version: 1, threads: [] };
}
export const serialize = (data) => JSON.stringify(data, null, 2) + "\n";

export const newId = () => `${Date.now().toString(36).slice(-5)}${Math.random().toString(36).slice(2, 5)}`;
export const isDraft = (t) => t.messages.length > 0 && t.messages.every((m) => m.pending);
export const pending = (t) => t.messages.filter((m) => m.pending);
// The person's unsent reply at the end of a submitted thread, if any.
export const draftReply = (t) => { const m = t.messages[t.messages.length - 1]; return !isDraft(t) && m?.pending ? m : null; };

/** Sets the person's draft in a thread: a new comment's text, or the reply at its end. Empty text removes it. */
export function setDraft(t, text, at = Date.now()) {
  if (isDraft(t)) { t.messages = text ? [{ who: "you", text, at, pending: true }] : []; return; }
  const m = draftReply(t);
  if (m && text) m.text = text;
  else if (m) t.messages.pop();
  else if (text) t.messages.push({ who: "you", text, at, pending: true });
}

/** Adds the person's reply under a submitted thread; it stays unsent until Submit comment. */
export function addReply(t, text, at = Date.now()) { if (text && !isDraft(t)) t.messages.push({ who: "you", text, at, pending: true }); }

/** Marks what was sent as sent: `sent` is [{ id, count }], each thread's message count when submitted. */
export function markSent(data, sent) {
  for (const s of sent) {
    const t = data.threads.find((x) => x.id === s.id);
    if (t) t.messages.slice(0, s.count).forEach((m) => { delete m.pending; });
  }
}

/** Drops every draft in a scope: new comments and unsent replies. */
export function discard(data, scope) {
  data.threads = data.threads.filter((t) => t.scope !== scope || !isDraft(t));
  for (const t of data.threads) if (t.scope === scope) t.messages = t.messages.filter((m) => !m.pending);
}
