import { exec, readTextFile, home } from "herdr";
import { git, gitOrThrow, slug, msg } from "./lib.js";

// The review guide, in the style of T3 Code's PR Review Guides: Claude reads the PR in a
// scratch worktree at its head and writes a tour in reading order. Each stop points at lines
// of the diff and says what to look for; a stop that found a problem carries a comment you can
// accept as a pending review comment.
//
// Claude runs in the background (nohup), writing its answer to a file in the clone's git dir,
// so a mod reload or a closed tab never loses a guide. The pane polls for that file.

// A scratch checkout of the PR head for Claude to read (guide and Ask Claude). Detached, under
// ~/.herdr/worktrees/<repo>/review-pr-<n>; your clone's branch and working tree stay as they are.
export async function scratchTree(clone, on, repoName, n, head) {
  let userHome = home();
  if (on) {
    const h = await exec("sh", ["-c", 'printf %s "$HOME"'], { on });
    userHome = h.stdout.trim() || userHome;
  }
  const path = `${userHome}/.herdr/worktrees/${slug(repoName)}/review-pr-${n}`;
  const exists = (await git(path, ["rev-parse", "--is-inside-work-tree"], on)).ok;
  if (exists) await gitOrThrow(path, ["checkout", "--quiet", "--detach", "--force", head], on);
  else await gitOrThrow(clone, ["worktree", "add", "--quiet", "--detach", path, head], on);
  return path;
}

export async function removeScratchTree(clone, on, path) {
  if (path?.includes("/.herdr/worktrees/")) await git(clone, ["worktree", "remove", "--force", path], on);
}

// Where a PR's guide for one head commit lives: <git-common-dir>/review/pr-<n>/.
export async function guidePaths(clone, on, n, head) {
  const common = await gitOrThrow(clone, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on);
  const dir = `${common}/review/pr-${n}`;
  const file = `${dir}/guide-${head.slice(0, 12)}`;
  return { dir, out: `${file}.json`, running: `${file}.running`, err: `${file}.err` };
}

function prompt(pr) {
  return [
    `You are helping a reviewer through GitHub pull request #${pr.number} in ${pr.repo}: "${pr.title}" by ${pr.author}.`,
    `The working directory is a checkout of the PR head. The change is \`git diff ${pr.base}...${pr.head}\`; read it, and read the`,
    `surrounding code as needed (git log, git show, and reading files are allowed). Do not modify anything.`,
    pr.description ? `\nThe PR description:\n<<<\n${pr.description.slice(0, 6000)}\n>>>\n` : "",
    `Write a review guide: a tour of the change in the order a reviewer should read it. Start with the core design change,`,
    `then what depends on it, then tests and the rest. Every file of the diff should be covered by some stop, but group trivial`,
    `files into one stop. For each stop say what the code does and what the reviewer should check. Only add a "comment" when you`,
    `found a real problem worth posting; write it as the review comment itself, in markdown, addressed to the author.`,
    ``,
    `Answer with ONLY a JSON object, no prose before or after, in this shape:`,
    `{"summary": "<2-4 sentences: what changes and why>", "risk": "low" | "medium" | "high",`,
    ` "stops": [{"title": "<short>", "path": "<file, relative to the repo root>", "line": <a line number on the new side of the diff>,`,
    `   "side": "new" | "old" (old only for a removed line), "why": "<what this part does, markdown>",`,
    `   "look_for": "<what to check here, markdown>", "severity": "blocker" | "major" | "minor" | "nit" | null,`,
    `   "comment": "<suggested review comment>" | null}],`,
    ` "wrap_up": "<what to confirm before approving>"}`,
    `Use only lines that are part of the diff's hunks for "line".`,
  ].join("\n");
}

const TOOLS = "Read,Grep,Glob,Bash(git diff:*),Bash(git log:*),Bash(git show:*),Bash(git blame:*)";

// Starts Claude on the guide in the background. Returns at once.
export async function startGuide(paths, tree, on, pr) {
  const script = [
    'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    'mkdir -p "$2" && rm -f "$4" "$5" && date +%s > "$3"',
    '( cd "$6" && claude -p "$1" --output-format json --allowedTools "$7" > "$4.tmp" 2> "$5"; ',
    '  code=$?; if [ $code -eq 0 ]; then mv "$4.tmp" "$4"; else echo "claude exited $code" >> "$5"; rm -f "$4.tmp"; fi; rm -f "$3" ) </dev/null >/dev/null 2>&1 &',
  ].join("\n");
  const r = await exec("sh", ["-c", script, "sh", prompt(pr), paths.dir, paths.running, paths.out, paths.err, tree, TOOLS], { on });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "couldn't start claude");
}

// The guide's state: { state: "none" | "running" | "failed" | "ready", guide?, error?, since? }
export async function readGuide(paths, on) {
  const read = async (p) => { try { return await readTextFile(p, { on }); } catch { return null; } };
  const out = await read(paths.out);
  if (out) {
    try { return { state: "ready", guide: parseGuide(out) }; }
    catch (e) { return { state: "failed", error: `The guide wasn't valid JSON: ${msg(e)}` }; }
  }
  const running = await read(paths.running);
  if (running) return { state: "running", since: Number(running.trim()) * 1000 };
  const err = await read(paths.err);
  if (err?.trim()) return { state: "failed", error: err.trim().split("\n").slice(-4).join(" ").slice(0, 400) };
  return { state: "none" };
}

// claude -p --output-format json wraps the answer: { result: "<text>" }. The text should be one
// JSON object; a fenced block or surrounding prose is tolerated.
export function parseGuide(text) {
  const envelope = JSON.parse(text);
  if (envelope.is_error) throw new Error(String(envelope.result ?? "claude reported an error"));
  const body = String(envelope.result ?? "");
  const start = body.indexOf("{"), end = body.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("no JSON object in Claude's answer");
  const g = JSON.parse(body.slice(start, end + 1));
  const stops = (Array.isArray(g.stops) ? g.stops : []).filter((s) => s && s.path).map((s, i) => ({
    id: i, title: String(s.title ?? s.path), path: String(s.path), line: Number(s.line) || null,
    side: s.side === "old" ? "old" : "new", why: String(s.why ?? ""), lookFor: String(s.look_for ?? ""),
    severity: s.severity ?? null, comment: s.comment ? String(s.comment) : null,
  }));
  return { summary: String(g.summary ?? ""), risk: g.risk ?? null, stops, wrapUp: String(g.wrap_up ?? "") };
}
