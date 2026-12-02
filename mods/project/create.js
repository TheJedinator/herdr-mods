// Making a project's worktree space: fetch, branch off origin's default branch,
// add the worktree, open a space with the chosen agent first and a shell second.
// The project dialog's both modes (cmd-shift-n, a repo's + in the sidebar) use it.

import { run, spaces, panes, exec, hc, home, appHome, readTextFile, knownAgents, notify } from "herdr";

export const AGENTS = ["pi", "omp", "opencode", "claude"];
const WORDS = [
  ["amber", "brisk", "calm", "crisp", "dense", "eager", "faint", "fleet", "glad", "hollow", "idle", "jolly",
   "keen", "lucid", "mild", "neat", "plain", "quiet", "rapid", "sharp", "tidy", "vast", "warm", "young"],
  ["anchor", "basin", "beacon", "bridge", "canyon", "cedar", "comet", "delta", "ember", "falcon", "garden",
   "harbor", "island", "juniper", "kettle", "ladder", "meadow", "needle", "orchard", "packet", "quarry",
   "ribbon", "saddle", "timber"],
];

// Generated names and bare names use the optional prefix; qualified names are used as typed.
function branchFor(typed, prefix) {
  const name = typed.trim() || WORDS.map((list) => list[Math.floor(Math.random() * list.length)]).join("-");
  return !prefix || name.includes("/") ? name : `${prefix}/${name}`;
}

export async function git(cwd, args, timeout = 30_000) {
  const r = await exec("git", args, { cwd, timeout });
  return { ok: r.code === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.stdout ?? "").trim() };
}

// ~ as the home folder, with / separators (git takes them on Windows too).
export const expand = (path, userHome = home()) => {
  const user = userHome.replace(/\\/g, "/").replace(/\/$/, "");
  return path.replace(/\\/g, "/").replace(/^~(?=\/|$)/, user);
};

// Where worktrees go: settings.json's worktrees.directory, else ~/.herdr/worktrees.
async function root() {
  const raw = await readTextFile(`${appHome()}/settings.json`);
  const directory = (raw === null ? {} : JSON.parse(raw))?.worktrees?.directory ?? "~/.herdr/worktrees";
  if (typeof directory !== "string" || !directory.trim()) throw new Error("worktrees.directory must be a non-empty path.");
  return expand(directory).replace(/\/+$/, "");
}

export async function projectsFile() {
  const dir = appHome();
  const [raw, localRaw] = await Promise.all([
    readTextFile(`${dir}/projects.json`),
    readTextFile(`${dir}/projects.local.json`),
  ]);
  const data = raw === null ? {} : JSON.parse(raw);
  const local = localRaw === null ? {} : JSON.parse(localRaw);
  return {
    defaultAgent: typeof data?.default_agent === "string" && data.default_agent ? data.default_agent : "omp",
    branchPrefix: local?.branch_prefix ?? "",
    projects: (local?.projects ?? []).filter((e) => typeof e?.path === "string"),
  };
}

// How to start an agent: its knownAgents() entry's run (programs.json adds flags there), else its key.
export async function argvFor(key) {
  try {
    const agent = (await knownAgents()).find((a) => a.key === key);
    if (agent?.run?.length) return agent.run;
  } catch {}
  return [key];
}

export const slug = (branch) => {
  const normalized = branch.normalize("NFC");
  const name = normalized.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
  if (name) return name;
  // Hash the original name so symbol-only branches do not share a folder.
  let hash = 2166136261;
  for (const char of normalized) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return `branch-${(hash >>> 0).toString(16).padStart(8, "0")}`;
};

// A failing setup only warns: the person's shell stays in the new space.
async function setup(command, terminal) {
  try {
    if (!terminal) throw new Error("Its terminal has not started yet.");
    const r = await hc(["send", terminal, `${command}\n`]);
    if (r.code !== 0) throw new Error(r.stderr || "hc send failed.");
  } catch (error) {
    notify({ level: "warning", title: "Setup failed", body: String(error) });
  }
}

// A tab's first terminal, once it has one (up to 3 s).
async function terminalOf(find, cx) {
  const deadline = Date.now() + 3_000;
  for (;;) {
    const tab = find();
    const terminal = tab && panes().find((p) => p.tab === tab.id && p.terminal)?.terminal;
    if (terminal || Date.now() >= deadline) return { tab, terminal: terminal ?? null };
    await cx.sleep(50);
  }
}

// Makes the worktree and its space. `step(text)` reports progress; throws with a message for the person.
// The local checkout is never touched: the branch starts at origin's default branch.
export async function createWorktree({ repo, typed, agent }, step, cx) {
  const name = repo.replace(/\/+$/, "").split("/").pop();
  const { branchPrefix, projects } = await projectsFile();
  const branch = branchFor(typed, branchPrefix);
  const setupCommand = projects.find((e) => expand(e.path).replace(/\/+$/, "") === repo)?.setup;
  const command = typeof setupCommand === "string" ? setupCommand.trim() : "";
  if ((await git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).ok)
    throw new Error(`Branch ${branch} already exists in ${name}.`);

  step("fetching…");
  const fetched = await git(repo, ["fetch", "origin"], 600_000);
  if (!fetched.ok) throw new Error(fetched.err || "git fetch origin failed.");

  const head = await git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  const base = head.ok && head.out ? head.out : "origin/main";
  if (!(await git(repo, ["rev-parse", "--verify", base])).ok) throw new Error(`There is no ${base}.`);

  const path = `${await root()}/${name}/${slug(branch)}`;
  step("creating worktree…");
  const add = await git(repo, ["worktree", "add", "-b", branch, path, base], 600_000);
  if (!add.ok) throw new Error(add.err || "git worktree add failed.");

  // Failures from here leave the worktree in place.
  step("opening space…");
  const argv = await argvFor(agent);
  // run() returns null, so the space is found by its folder.
  run("space.new", { folder: path, tab: agent, argv });
  const deadline = Date.now() + 3_000;
  let space;
  while (!(space = spaces().find((s) => s.folder === path)) && Date.now() < deadline) await cx.sleep(50);
  if (!space) throw new Error(`The new space did not appear. ${path} is there.`);
  run("tab.new", { space: space.id, folder: path, focus: false });
  if (command) {
    const { terminal } = await terminalOf(() => spaces().find((s) => s.id === space.id)?.tabs?.[1], cx);
    await setup(command, terminal);
  }
  return { branch, path, space: space.id };
}
