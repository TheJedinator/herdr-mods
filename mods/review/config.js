import { appHome, readTextFile } from "herdr";

export async function reviewScope() {
  const raw = await readTextFile(`${appHome()}/review.local.json`);
  const local = raw === null ? {} : JSON.parse(raw);
  return { org: local?.org ?? "", teams: local?.teams ?? [] };
}

// Diff token colours: "one-dark-pro", "dark-plus", or "theme" (follows the Herdr theme).
// Light appearances always use "theme".
export const PALETTE = "one-dark-pro";

// How often the panel checks for new review requests (ms), while the window is visible.
export const POLL_MS = 3 * 60 * 1000;
