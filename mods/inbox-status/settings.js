// Inbox settings: ~/.config/herdr-app/inbox.json. inbox-status owns the file and publishes the merged
// settings as shared "inbox.settings"; other mods change it with shared "inbox.settings.update".
// The Slack sweep is off by default.

import * as fs from "fs/promises";

export const DEFAULTS = {
  llm: { harness: "yukon", model: "ws-llm-gateway/fireworks-deepseek-v4.1-flash-1214", agent: "" },
  github: { enabled: true, everyMin: 3, reviews: "direct" },
  slack: { enabled: false, everyMin: 60, hours: [9, 19] },
  snoozeMin: 240,
};

const isObject = (v) => v && typeof v === "object" && !Array.isArray(v);

export function withDefaults(s) {
  const out = {};
  for (const [k, v] of Object.entries(DEFAULTS)) out[k] = isObject(v) ? { ...v, ...(isObject(s?.[k]) ? s[k] : {}) } : s?.[k] !== undefined ? s[k] : v;
  return out;
}

export function patch(s, p) {
  const out = { ...s };
  for (const [k, v] of Object.entries(p ?? {})) out[k] = isObject(v) && isObject(s[k]) ? { ...s[k], ...v } : v;
  return out;
}

export async function loadSettings(path) {
  try { return { settings: withDefaults(JSON.parse(await fs.readFile(path, "utf8"))), error: null, missing: false }; }
  catch (e) { return { settings: withDefaults({}), error: String(e?.message ?? e).includes("No such") || String(e).includes("ENOENT") ? null : String(e?.message ?? e), missing: true }; }
}

export async function saveSettings(path, s) {
  await fs.writeFile(path, JSON.stringify(s, null, 2) + "\n");
}

// [from, to) in local hours; [0, 24] is all day, and a range can wrap past midnight.
export const inHours = (h, [from, to]) => (from <= to ? h >= from && h < to : h >= from || h < to);
