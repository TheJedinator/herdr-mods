// Splitting one `git diff` of every file into each file's hunk lines, capped
// so a frame never holds an unbounded diff.
export const MAX_LINES = 1500;
// A file past the cap ends in a "\" row (shown, not commentable) saying how much is left out.
export const clip = (lines) => {
  const kept = lines.slice(0, MAX_LINES).map((l) => l.length > 4000 ? l.slice(0, 4000) + "… (line truncated)" : l);
  return lines.length > MAX_LINES ? [...kept, `\\ … ${lines.length - MAX_LINES} more lines not shown`] : kept;
};

export function splitDiff(text) {
  // git ends a ---/+++ path that has a space with a tab.
  const out = new Map(), unq = (s) => s.replace(/\t$/, "").replace(/^"|"$/g, "");
  let path = null, minus = null, lines = [], binary = false, inHunk = false;
  const flush = () => { if (path !== null) out.set(path, lines.length ? clip(lines) : [binary ? "Binary file changed" : "No text diff available"]); };
  for (const line of text.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush(); lines = []; binary = false; inHunk = false; minus = null;
      const m = /^diff --git "?a\/(.*?)"? "?b\/(.*?)"?$/.exec(line); path = m ? m[2] : null;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("--- a/") || line.startsWith('--- "a/')) minus = unq(line.slice(4)).slice(2);
      else if (line.startsWith("+++ b/") || line.startsWith('+++ "b/')) path = unq(line.slice(4)).slice(2);
      else if (line === "+++ /dev/null" && minus) path = minus;
      else if (line.startsWith("Binary files ")) binary = true;
      else if (line.startsWith("@@")) { inHunk = true; lines.push(line); }
      continue;
    }
    lines.push(line);
  }
  flush();
  return out;
}

/** Text safe to type into a terminal: newlines and tabs only, no escape or other control characters
 *  (diff lines, paths and PR titles come from other people). */
export const clean = (text) => text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
