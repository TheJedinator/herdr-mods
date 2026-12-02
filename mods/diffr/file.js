// File mode (`diffr <file>`): one file, any path, against the copy kept when you last
// submitted (a round). The whole file shows; what changed since that round is + and −.
export const ROUND = "round.txt";

/** The file's diff lines: the `git diff --no-index -U<all>` hunk when it changed, else every line as context. */
export function fileLines(text, diff) {
  const at = diff ? diff.indexOf("\n@@") : -1;
  if (at >= 0) return diff.slice(at + 1).replace(/\n$/, "").split("\n").filter((l) => !l.startsWith("\\ "));
  if (!text) return [];
  const lines = text.replace(/\n$/, "").split("\n");
  return [`@@ -1,${lines.length} +1,${lines.length} @@`, ...lines.map((l) => ` ${l}`)];
}
