#!/usr/bin/env python3
"""Install this Herdr profile from a checkout. Python 3.9+ standard library only.

The shell wrapper obtains the two pinned Power Tools revisions. This helper validates a
complete source, plans every change, and only then writes the Herdr home. It never talks
to the running Herdr app. Files already in the home that are not part of the source are
left alone; generated typings, machine-local files and private data are preserved.
"""
import argparse
import copy
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile

BASE_SHA = "a0c2085ee62c8391ea0bd6a565bce9e6c076dadc"
EDITOR_SHA = "3f2e36c3d104776aba3622766cb68508e5812463"
POWERTOOLS_URL = "https://github.com/TheJedinator/herdr-powertools.git"

# The mods in the pinned base revision's packages/. file-editor is replaced by the
# editor revision; editor-links stays at the base revision.
POWER_MODS = [
    "agent-usage", "back-and-forward", "database-explorer", "editor-links",
    "file-editor", "file-explorer", "git-diff", "git-panel", "go-to",
    "go-to-file", "hide-names", "issues", "machine-stats", "mark-agents-unread",
    "pane-menu", "pane-names", "powertools-settings", "project-search",
    "quick-actions", "side-names", "spaces-sidebar", "spotify-mini",
    "tabs-names", "toast-names",
]

# Mods this profile used to install and no longer does. A real directory under
# mods/ with one of these names is backed up and then removed: layouts and keys
# here no longer address them.
RETIRED_MODS = ["project"]

SKIP_DIRS = {".git", "node_modules", "__pycache__"}
GENERATED_NAMES = {"jsconfig.json", ".DS_Store"}
PRIVATE_NAMES = {"factories.json"}
PRESERVE_SUFFIXES = (".d.ts", ".local.json", ".error")


class Failure(Exception):
    pass


def mode_of(path):
    return stat.S_IMODE(path.stat().st_mode)


def is_link(path):
    return os.path.lexists(path) and Path(path).is_symlink()


def json_bytes(value):
    return (json.dumps(value, indent=2, ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")


def load_json(path, what):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError) as error:
        raise Failure(f"cannot read {what} {path}: {error}")


def merge(source, target):
    """source wins; unrelated target keys and sections survive."""
    if isinstance(source, dict) and isinstance(target, dict):
        result = copy.deepcopy(target)
        for key, value in source.items():
            result[key] = merge(value, result[key]) if key in result else copy.deepcopy(value)
        return result
    return copy.deepcopy(source)


def preserved(relative):
    """Files Herdr or the person owns: never copy over them, never delete them."""
    if any(part in SKIP_DIRS for part in relative.parts):
        return True
    name = relative.name
    return name in GENERATED_NAMES or name in PRIVATE_NAMES or name.endswith(PRESERVE_SUFFIXES)


def source_entries(root):
    """All source directories and files, relative to root, honouring preserve rules."""
    root = Path(root)
    directories, files = [], {}
    for folder, dirnames, filenames in os.walk(root, followlinks=False):
        folder = Path(folder)
        kept = []
        for name in sorted(dirnames):
            path = folder / name
            if name in SKIP_DIRS:
                continue
            if path.is_symlink():
                raise Failure(f"source contains a symlink: {path}")
            kept.append(name)
            directories.append(path.relative_to(root))
        dirnames[:] = kept
        for name in sorted(filenames):
            path = folder / name
            relative = path.relative_to(root)
            if preserved(relative):
                continue
            if path.is_symlink():
                raise Failure(f"source contains a symlink: {path}")
            if path.is_file():
                files[relative] = path
    return directories, files


def find_power_mods(base_packages):
    base_packages = Path(base_packages)
    if not base_packages.is_dir():
        raise Failure(f"no Power Tools packages in the base revision: {base_packages}")
    mods = {}
    for package in sorted(base_packages.iterdir()):
        mods_dir = package / "mods"
        if not mods_dir.is_dir():
            continue
        for source in sorted(mods_dir.iterdir()):
            if not source.is_dir():
                continue
            if not (source / "mod.json").is_file():
                raise Failure(f"incomplete Power Tools mod: {source}")
            if source.name == "file-editor":
                continue  # replaced by the editor revision
            if source.name in mods:
                raise Failure(f"more than one Power Tools package contains {source.name}")
            mods[source.name] = source
    missing = [name for name in POWER_MODS if name != "file-editor" and name not in mods]
    if missing:
        raise Failure("the base revision is missing: " + ", ".join(missing))
    return mods


def preview_tweak(main_js):
    """The deterministic local change: 15pt Markdown preview at exactly two sites."""
    needle = ".child(div().w_full().max_w(820).child(this.page("
    replacement = ".child(div().w_full().max_w(820).text_size(15).child(this.page("
    if main_js.count(needle) != 2:
        raise Failure("file-editor: expected exactly two Markdown preview sites to tweak")
    return main_js.replace(needle, replacement)


SPACES_PLUS = (
    '.child(this.button(t, "space-new", "plus", "New space", () => run("space.new"))))',
    '.child(this.button(t, "space-new", "plus", "New space", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }))))',
)


def spaces_sidebar_tweak(main_js):
    """The sidebar's plus opens the same menu as the tab bar's, not one bare space."""
    needle, replacement = SPACES_PLUS
    if main_js.count(needle) != 1:
        raise Failure("spaces-sidebar: expected exactly one New space button to retarget")
    return main_js.replace(needle, replacement)


def find_node(node, mod):
    if isinstance(node, dict):
        content = node.get("content")
        if isinstance(content, dict) and content.get("mod") == mod:
            return node
        for child in node.get("children", []) or []:
            found = find_node(child, mod)
            if found is not None:
                return found
    elif isinstance(node, list):
        for child in node:
            found = find_node(child, mod)
            if found is not None:
                return found
    return None


def filter_personal_layout(layout, cloud_ok, factory_ok):
    """The private layout's optional blocks, decided by what is actually installed."""
    def walk(node):
        if not isinstance(node, dict):
            return
        children = node.get("children")
        if not isinstance(children, list):
            return
        kept = []
        for child in children:
            content = child.get("content") if isinstance(child, dict) else None
            mod = content.get("mod") if isinstance(content, dict) else None
            if mod == "cloud-agents" and not cloud_ok:
                continue
            if mod == "product-factory" and not factory_ok:
                continue
            walk(child)
            kept.append(child)
        node["children"] = kept

    walk(layout)
    if factory_ok and find_node(layout, "product-factory") is None:
        children = layout.setdefault("children", [])
        if not isinstance(children, list):
            raise Failure("layouts/herdr.json: root children is not a list")
        children.append({
            "id": "product-factory",
            "type": "block",
            "content": {"mod": "product-factory"},
            "size": {"px": 320},
            "min": 280,
        })
    return layout


class Planner:
    def __init__(self, app_home, bin_dir):
        self.app_home = Path(app_home)
        self.bin_dir = Path(bin_dir)
        self.directories = set()
        self.changes = []
        self.removals = []
        self.groups = {}

    def check_root(self, root):
        if os.path.lexists(root):
            if root.is_symlink():
                raise Failure(f"refusing to use a symlink as a managed directory: {root}")
            if not root.is_dir():
                raise Failure(f"expected a directory: {root}")

    def check_dir(self, path, anchor):
        """Every existing part of path below anchor is a real directory."""
        path, anchor = Path(path), Path(anchor)
        self.check_root(anchor)
        try:
            relative = path.relative_to(anchor)
        except ValueError:
            raise Failure(f"internal error: {path} is outside {anchor}")
        current = anchor
        for part in relative.parts:
            current = current / part
            if os.path.lexists(current):
                if current.is_symlink():
                    raise Failure(f"refusing symlink traversal at {current}")
                if not current.is_dir():
                    raise Failure(f"expected a directory: {current}")

    def check_file(self, path, anchor):
        path = Path(path)
        self.check_dir(path.parent, anchor)
        if os.path.lexists(path):
            if path.is_symlink():
                raise Failure(f"refusing symlink traversal at {path}")
            if not path.is_file():
                raise Failure(f"expected a regular file: {path}")

    def add_dir(self, path, anchor, group=None, action=None):
        path = Path(path)
        self.check_dir(path, anchor)
        self.directories.add(path)
        if not path.is_dir():
            if group:
                self.touch(group, action)

    def touch(self, group, action):
        if not group:
            return
        previous = self.groups.get(group)
        if previous is None or (previous != "install" and action == "install"):
            self.groups[group] = action

    def add_file(self, source, target, anchor, group, action, data=None,
                 preserve_mode=True, compare_mode=False):
        source, target = Path(source), Path(target)
        self.check_file(target, anchor)
        exists = os.path.lexists(target)
        if data is None:
            try:
                data = source.read_bytes()
            except OSError as error:
                raise Failure(f"cannot read {source}: {error}")
        if exists:
            try:
                current = target.read_bytes()
            except OSError as error:
                raise Failure(f"cannot read {target}: {error}")
            target_mode = mode_of(target)
        else:
            current = None
            target_mode = None
        source_mode = mode_of(source)
        wanted_mode = (target_mode if preserve_mode and exists else source_mode)
        if exists and current == data and (not compare_mode or target_mode == wanted_mode):
            return
        self.touch(group, action)
        self.changes.append({
            "target": target,
            "data": data,
            "mode": wanted_mode,
            "existed": exists,
        })

    def add_tree(self, source, target, anchor, group, action, overrides=None):
        source, target = Path(source), Path(target)
        overrides = overrides or {}
        if not source.is_dir():
            raise Failure(f"missing source directory: {source}")
        self.add_dir(target, anchor, group, action)
        directories, files = source_entries(source)
        for relative in directories:
            self.add_dir(target / relative, anchor, group, action)
        for relative, path in files.items():
            key = relative.as_posix()
            data = overrides.get(key)
            self.add_file(path, target / relative, anchor, group, action, data=data)
        missing_overrides = set(overrides) - {path.as_posix() for path in files}
        if missing_overrides:
            raise Failure(f"override has no source file in {source}: {sorted(missing_overrides)}")

    def add_removal(self, path, anchor, group):
        """Removes a retirement: only a real directory of ours, never a symlink."""
        path = Path(path)
        self.check_dir(path, anchor)
        if not os.path.lexists(path):
            return
        if path.is_symlink() or not path.is_dir():
            raise Failure(f"refusing to remove {path}: not a plain directory")
        self.touch(group, "remove")
        self.removals.append(path)

    def add_json_merge(self, source, target, anchor, group, enabled=True):
        if not enabled:
            return
        source, target = Path(source), Path(target)
        self.check_file(target, anchor)
        desired = load_json(source, "source settings")
        if not isinstance(desired, dict):
            raise Failure(f"expected a JSON object in {source}")
        exists = os.path.lexists(target)
        if exists:
            current = load_json(target, "existing settings")
            if not isinstance(current, dict):
                raise Failure(f"expected a JSON object in {target}")
            mode = mode_of(target)
        else:
            current = {}
            mode = mode_of(source)
        combined = merge(desired, current)
        if exists and current == combined:
            return
        self.touch(group, "merge" if exists else "install")
        self.changes.append({
            "target": target,
            "data": json_bytes(combined),
            "mode": mode,
            "existed": exists,
        })

    def add_json_file(self, desired, target, anchor, group, action):
        target = Path(target)
        self.check_file(target, anchor)
        exists = os.path.lexists(target)
        if exists:
            current = load_json(target, "existing JSON")
            if current == desired:
                return
            mode = mode_of(target)
        else:
            mode = 0o644
        self.touch(group, action)
        self.changes.append({
            "target": target,
            "data": json_bytes(desired),
            "mode": mode,
            "existed": exists,
        })


class Backup:
    def __init__(self, app_home, stamp):
        self.app_home = Path(app_home)
        self.root = None
        self.stamp = stamp
        self.count = 0

    def save(self, target):
        target = Path(target)
        if self.root is None:
            backups = self.app_home / "backups"
            if os.path.lexists(backups):
                if backups.is_symlink() or not backups.is_dir():
                    raise Failure(f"refusing symlink traversal at {backups}")
            base = backups / f"herdr-mods-{self.stamp}"
            candidate = base
            suffix = 1
            while os.path.lexists(candidate):
                candidate = Path(f"{base}-{suffix}")
                suffix += 1
            try:
                candidate.mkdir(parents=True)
            except OSError as error:
                raise Failure(f"cannot create backup directory {candidate}: {error}")
            self.root = candidate
        try:
            relative = target.relative_to(self.app_home)
        except ValueError:
            digest = hashlib.sha256(str(target.parent).encode("utf-8")).hexdigest()[:12]
            relative = Path("external") / digest / target.name
        destination = self.root / relative
        try:
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target, destination)
        except OSError as error:
            raise Failure(f"cannot back up {target}: {error}")
        self.count += 1


def atomic_write(target, data, mode):
    target = Path(target)
    descriptor, temporary = tempfile.mkstemp(prefix=".herdr-install-", dir=target.parent)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
        os.chmod(temporary, mode)
        os.replace(temporary, target)
    except OSError:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def local_mods(repo):
    root = Path(repo) / "mods"
    if not root.is_dir():
        raise Failure(f"no local mods directory: {root}")
    mods = {}
    for source in sorted(root.iterdir()):
        if not source.is_dir():
            continue
        if not (source / "mod.json").is_file():
            raise Failure(f"incomplete local mod: {source}")
        mods[source.name] = source
    if not mods:
        raise Failure(f"no local mods found in {root}")
    return mods


def plan(args):
    repo = Path(args.repo)
    app_home = Path(args.app_home)
    bin_dir = Path(args.bin_dir)
    planner = Planner(app_home, bin_dir)

    planner.check_root(app_home)
    planner.check_root(bin_dir)
    planner.add_dir(app_home, app_home)
    planner.add_dir(bin_dir, bin_dir)
    for name in ("mods", "layouts", "themes"):
        planner.add_dir(app_home / name, app_home)

    local = local_mods(repo)
    power = find_power_mods(args.base_packages)
    overlap = sorted(set(local) & set(power))
    if overlap:
        raise Failure("local mods also exist in Power Tools: " + ", ".join(overlap))

    editor_mod = Path(args.editor_mod)
    for relative in (
        "mod.json", "main.js", "mermaid-preview.py", "markdown-mermaid.mjs",
        "markdown-mermaid-render.js", "vendor/mermaid.min.js", "vendor/mermaid.LICENSE",
    ):
        if not (editor_mod / relative).is_file():
            raise Failure(f"the editor revision is missing {relative}")
    editor_main = (editor_mod / "main.js").read_text(encoding="utf-8")
    editor_override = {"main.js": preview_tweak(editor_main).encode("utf-8")}

    sidebar_override = {"main.js": spaces_sidebar_tweak((power["spaces-sidebar"] / "main.js").read_text(encoding="utf-8")).encode("utf-8")}
    for name, source in power.items():
        target = app_home / "mods" / name
        existed = target.is_dir() and not target.is_symlink()
        planner.add_tree(source, target, app_home, f"mods/{name}", "update" if existed else "install",
                         overrides=sidebar_override if name == "spaces-sidebar" else None)
    for name, source in local.items():
        target = app_home / "mods" / name
        existed = target.is_dir() and not target.is_symlink()
        planner.add_tree(source, target, app_home, f"mods/{name}", "update" if existed else "install")
    target = app_home / "mods" / "file-editor"
    existed = target.is_dir() and not target.is_symlink()
    planner.add_tree(editor_mod, target, app_home, "mods/file-editor",
                     "update" if existed else "install", overrides=editor_override)

    for name in RETIRED_MODS:
        planner.add_removal(app_home / "mods" / name, app_home, f"mods/{name}")

    cloud_ok = all(
        (app_home / "mods" / name / "mod.json").is_file()
        and not (app_home / "mods" / name / "mod.json").is_symlink()
        for name in ("cloud-agents", "cloud-agents-menu")
    )
    factory_ok = (
        cloud_ok
        and shutil.which("node") is not None
        and (app_home / "mods" / "product-factory" / "mod.json").is_file()
        and (app_home / "mods" / "product-factory" / "factories.json").is_file()
    )

    layouts = repo / "layouts"
    for source in sorted(layouts.glob("*.json")):
        desired = load_json(source, "layout")
        if not isinstance(desired, dict):
            raise Failure(f"expected a JSON object in {source}")
        if source.name == "herdr.json":
            desired = filter_personal_layout(desired, cloud_ok, factory_ok)
        target = app_home / "layouts" / source.name
        action = "update" if os.path.lexists(target) else "install"
        planner.add_json_file(desired, target, app_home, f"layouts/{source.name}", action)

    for source in sorted((repo / "themes").glob("*.json")):
        target = app_home / "themes" / source.name
        action = "update" if os.path.lexists(target) else "install"
        planner.add_file(source, target, app_home, f"themes/{source.name}", action)

    for source in sorted((repo / "bin").iterdir()):
        if not source.is_file():
            continue
        target = bin_dir / source.name
        action = "update" if os.path.lexists(target) else "install"
        planner.add_file(source, target, bin_dir, str(target), action,
                         preserve_mode=False, compare_mode=True)

    planner.add_json_merge(repo / "keys.json", app_home / "keys.json", app_home, "keys.json")
    planner.add_json_merge(repo / "settings.json", app_home / "settings.json", app_home, "settings.json")
    planner.add_json_merge(repo / "programs.json", app_home / "programs.json", app_home,
                           "programs.json", enabled=args.programs)

    projects = app_home / "projects.json"
    planner.check_file(projects, app_home)
    if not os.path.lexists(projects):
        planner.add_file(repo / "projects.json", projects, app_home, "projects.json", "install")

    return planner


def report(planner, check_only):
    verbs = {"install": "install", "update": "update", "merge": "merge", "remove": "remove"}
    done = {"install": "installed", "update": "updated", "merge": "merged", "remove": "removed"}
    for group in sorted(planner.groups):
        action = planner.groups[group]
        if check_only:
            print(f"would {verbs[action]} {group}")
        else:
            print(f"{done[action]} {group}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--app-home", required=True)
    parser.add_argument("--bin-dir", required=True)
    parser.add_argument("--base-packages", required=True)
    parser.add_argument("--editor-mod", required=True)
    parser.add_argument("--stamp", required=True)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--programs", action="store_true")
    args = parser.parse_args(argv)

    try:
        planner = plan(args)
        pending = bool(planner.changes) or bool(planner.removals) or any(
            not directory.is_dir() for directory in planner.directories
        )
        if args.check:
            if pending:
                report(planner, True)
                print("check only: no files written.")
            else:
                print("already up to date; check only: no files written.")
            return 0
        if not pending:
            print("already up to date.")
            return 0

        for directory in sorted(planner.directories, key=lambda path: (len(path.parts), str(path))):
            if directory.is_dir():
                continue
            if os.path.lexists(directory) and directory.is_symlink():
                raise Failure(f"refusing symlink traversal at {directory}")
            try:
                directory.mkdir(parents=True, exist_ok=True)
            except OSError as error:
                raise Failure(f"cannot create {directory}: {error}")

        backup = Backup(args.app_home, args.stamp)
        for change in planner.changes:
            if change["existed"]:
                backup.save(change["target"])
        for directory in planner.removals:
            for target in sorted(directory.rglob("*")):
                if target.is_file() and not target.is_symlink():
                    backup.save(target)
        for change in planner.changes:
            target = change["target"]
            try:
                atomic_write(target, change["data"], change["mode"])
            except OSError as error:
                raise Failure(f"cannot write {target}: {error}")
        for directory in planner.removals:
            try:
                shutil.rmtree(directory)
            except OSError as error:
                raise Failure(f"cannot remove {directory}: {error}")
        report(planner, False)
        if backup.count:
            print(f"backed up {backup.count} changed file(s) to {backup.root}")
        print("done. No layout was switched and the running Herdr app was not touched.")
        return 0
    except Failure as error:
        print(f"error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())