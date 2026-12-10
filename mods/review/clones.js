import { spaces } from "herdr";
import { repoAt, git, fetchPull, pullRef } from "./lib.js";

// Local clones by GitHub repo, so any PR in a repo I have checked out gets the local diff,
// not only PRs in the focused space's repo. Found from Herdr spaces' folders; a folder is
// read once per session. Clones picked by hand are remembered in localStorage.
const PICKED = "review.clones";
const byFolder = new Map(); // `${on}:${folder}` -> Promise<repoAt result | null>

const picked = () => { try { return JSON.parse(localStorage.getItem(PICKED) ?? "{}"); } catch { return {}; } };

const cloneKey = (repo, host) => `${host === "github.com" ? "" : host + "/"}${repo}`.toLowerCase();

export function rememberClone(repo, main, host) {
  localStorage.setItem(PICKED, JSON.stringify({ ...picked(), [cloneKey(repo, host)]: { main } }));
}

// The clone must match both the repository and its GitHub host.
export async function cloneFor(repo, host = "github.com") {
  const want = repo.toLowerCase();
  for (const s of spaces()) {
    if (!s.folder) continue;
    const k = `${s.machine ?? ""}:${s.folder}`;
    if (!byFolder.has(k)) byFolder.set(k, repoAt(s.folder, s.machine ?? null).catch(() => null));
    const r = await byFolder.get(k);
    if (r?.repo.toLowerCase() === want && r.host.toLowerCase() === host.toLowerCase()) return r;
  }
  const p = picked()[cloneKey(repo, host)];
  return p ? { main: p.main, on: p.on ?? null, host } : null;
}

// Fetches each open PR's head into its clone's hidden refs when it moved, so opening the
// PR needs no network. One pass at a time; rows need { repo, number, head, target }.
let running = false;
export async function prefetch(rows) {
  if (running) return;
  running = true;
  try {
    for (const r of rows) {
      if (!r.head || !r.target) continue;
      const c = await cloneFor(r.repo, /^https:\/\/([^/]+)/i.exec(r.url)?.[1]);
      if (!c) continue;
      const have = await git(c.main, ["rev-parse", "--verify", "--quiet", pullRef(r.number, "head")], c.on);
      if (have.out === r.head) continue;
      await fetchPull(c.main, c.on, r.number, r.target).catch(() => {});
    }
  } finally { running = false; }
}
