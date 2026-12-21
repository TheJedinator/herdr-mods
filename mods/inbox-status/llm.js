// Headless LLM runs through a configurable harness. Settings choose `llm.harness` ("yukon" or "pi").
// Each driver names the binary and argv; the prompt arrives on stdin (Yukon's CLI is killed when the
// prompt is a long argv entry). The reply is the harness's own event stream, parsed to the last
// assistant text and then to JSON.

const PI_TOOLS = "mcplocker_search_tools,mcplocker_invoke_tool";

export function invocation(cfg) {
  const harness = cfg?.harness ?? "yukon";
  const model = String(cfg?.model ?? "");
  const agent = String(cfg?.agent ?? "");
  if (harness === "yukon") {
    return { bin: "yukon", args: [
      "run", "--archived", "--format", "json", "--auto",
      ...(model ? ["--model", model] : []),
      ...(agent ? ["--agent", agent] : []),
    ] };
  }
  if (harness === "pi" || harness === "wally") {
    const slash = model.indexOf("/");
    const provider = slash > 0 ? model.slice(0, slash) : "";
    const id = slash > 0 ? model.slice(slash + 1) : model;
    return { bin: harness, args: [
      "-p", "--no-session", "--no-context-files", "--mode", "json", "--thinking", "off",
      ...(provider ? ["--provider", provider] : []),
      ...(id ? ["--model", id] : []),
      "--tools", PI_TOOLS,
    ] };
  }
  throw new Error(`unknown harness "${harness}" (use yukon or pi)`);
}

export function fromText(raw) {
  const text = String(raw ?? "").trim();
  try { return JSON.parse(text); } catch {}
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) { try { return JSON.parse(fence[1].trim()); } catch {} }
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch {} }
  throw new Error(`model reply was not JSON: ${text.slice(0, 120).replace(/\s+/g, " ")}`);
}

export function parseOutput(harness, stdout) {
  let text = "", messageId = null;
  for (const line of String(stdout ?? "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let ev;
    try { ev = JSON.parse(trimmed); } catch { continue; }
    if (harness === "yukon" && ev.type === "text" && typeof ev.part?.text === "string") {
      const id = ev.part.messageID ?? null;
      if (id !== messageId) { messageId = id; text = ""; }
      text += ev.part.text;
    }
    if ((harness === "pi" || harness === "wally") && ev.type === "message_end" && ev.message?.role === "assistant") {
      const parts = (ev.message.content ?? []).filter((p) => p.type === "text" && typeof p.text === "string");
      if (parts.length) text = parts.map((p) => p.text).join("");
    }
  }
  if (!text) throw new Error(`no reply text from ${harness}`);
  return fromText(text);
}
