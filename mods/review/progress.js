// Reviewed files: a mark holds while the file's content is the one it was marked at, so a
// push keeps the marks of every file it did not touch and drops the rest. The content id
// names both sides of the change, so a base-side edit or a mode change counts too.

function fingerprint(text) {
  let h = 0x811c9dc5;
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

// `git diff --raw -z -M` -> Map(path -> content id). A rename names both paths and is
// marked under the new one; a deletion keeps its old blob, so the zero new blob is never
// confused with an empty addition.
export function rawIds(out) {
  const parts = String(out ?? "").split("\0"), ids = new Map();
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i].startsWith(":")) continue;
    const [om, nm, ob, nb, st] = parts[i].slice(1).split(/\s+/);
    const first = parts[++i] ?? "";
    const path = /^[RC]/.test(st) ? parts[++i] ?? "" : first;
    if (path && nb) ids.set(path, `${st}:${om}:${nm}:${ob}:${nb}:${first}`);
  }
  return ids;
}

// The API's files, when there is no clone: the patch is the change, or, for a file GitHub
// sends no patch for (binary, too large), the head blob plus the base commit it was read
// against, so either side moving drops the mark.
export function apiIds(files, base) {
  const ids = new Map();
  for (const f of files ?? []) {
    const id = typeof f.patch === "string" ? `p:${f.oldPath ?? ""}:${f.sha ?? ""}:${fingerprint(f.patch)}` : f.sha ? `s:${f.sha}:${base ?? ""}:${f.oldPath ?? ""}` : null;
    if (id) ids.set(f.path, id);
  }
  return ids;
}

export function reviewed(marks, path, id) { return Boolean(id) && marks?.[path] === id; }

// The next file after `from` that is not reviewed at its current content, wrapping once.
export function nextUnreviewed(files, marks, ids, from) {
  const n = files?.length ?? 0;
  if (!n) return null;
  const at = from == null ? -1 : files.findIndex((f) => f.path === from);
  for (let k = 1; k <= n; k++) {
    const f = files[(at + k + n) % n];
    if (!reviewed(marks, f.path, ids?.get(f.path))) return f.path;
  }
  return null;
}
