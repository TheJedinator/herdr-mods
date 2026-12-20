import { exec } from "herdr";

export async function handleLink({ link, source }) {
  if (link.kind !== "url") return "pass";
  const owner = source?.terminal ?? source?.pane;
  if (!owner) return "pass";
  try {
    const r = await exec("herdr-web-browser", ["--owner", owner, "open", link.url, "--show"], { timeout: 15000 });
    return r.code === 0 ? "handled" : "pass";
  } catch {
    return "pass";
  }
}
