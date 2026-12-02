// A directory tree flattened into visible rows, with totals computed before folding.
export function fileTree(files, collapsed = new Set()) {
  const root = { children: new Map() };
  for (const file of files) {
    const parts = file.path.split("/");
    let parent = root, path = "";
    parts.forEach((name, i) => {
      path = path ? `${path}/${name}` : name;
      if (i === parts.length - 1) {
        parent.children.set(name, { kind: "file", name, path, file, add: file.add, del: file.del });
      } else {
        if (!parent.children.has(name)) parent.children.set(name, { kind: "folder", name, path, children: new Map(), count: 0, add: 0, del: 0 });
        parent = parent.children.get(name);
        parent.count++; parent.add += file.add; parent.del += file.del;
      }
    });
  }
  const rows = [];
  const walk = (parent, depth) => {
    const children = [...parent.children.values()].sort((a, b) =>
      (a.kind === b.kind ? 0 : a.kind === "folder" ? -1 : 1) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const node of children) {
      const closed = node.kind === "folder" && collapsed.has(node.path);
      rows.push({ ...node, depth, closed });
      if (node.kind === "folder" && !closed) walk(node, depth + 1);
    }
  };
  walk(root, 0);
  return rows;
}

// NUL separators preserve tabs and non-ASCII commit subjects. Merge commits use
// their first parent for the single-commit diff, without changing the worktree.
export async function reviewCommits(git, base, head) {
  const r = await git(["log", "--reverse", "--topo-order", "--format=%H%x00%P%x00%s", "-z", `${base}..${head}`, "--"]);
  if (!r.ok) throw new Error(r.err);
  const fields = r.out.split("\0"), commits = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i]) commits.push({ sha: fields[i], parent: fields[i + 1].split(" ")[0], title: fields[i + 2] });
  }
  return commits;
}
