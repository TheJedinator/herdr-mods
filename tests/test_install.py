#!/usr/bin/env python3
"""Focused, isolated tests for the portable installer.

Run from the repo root (or anywhere):
    python3 -m unittest discover -s tests -v

Each test builds a synthetic two-commit Power Tools Git store. Nothing is written to a
real Herdr home and no network is needed.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[1]
INSTALL = REPO / "install.sh"
BASE_SHA = "a0c2085ee62c8391ea0bd6a565bce9e6c076dadc"
EDITOR_SHA = "3f2e36c3d104776aba3622766cb68508e5812463"


def git(repo, *args):
    subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True, text=True)


def write(path, text=""):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


class InstallerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="herdr-install-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = self.tmp / "home"
        self.bin = self.tmp / "bin"
        self.home.mkdir()
        self.bin.mkdir()
        write(self.home / "AGENTS.md", "# test home\n")
        self.store = self.tmp / "powertools"
        self.store.mkdir()
        self.make_power_store()
        self.env = {
            **os.environ,
            "HERDR_APP_HOME": str(self.home),
            "HERDR_BIN_DIR": str(self.bin),
        }
        # The real script pins two public commits. A fixture cannot choose commit IDs,
        # so run a copy whose only edit is those two pins, pointing at fixture tags.
        self.source = self.tmp / "source"
        self.source.mkdir()
        for entry in REPO.iterdir():
            if entry.name not in {"install.sh", ".git", "packages", "tests"}:
                (self.source / entry.name).symlink_to(entry)
        self.installer = self.source / "install.sh"
        script = INSTALL.read_text(encoding="utf-8")
        self.assertIn(f"BASE_SHA={BASE_SHA}", script)
        self.assertIn(f"EDITOR_SHA={EDITOR_SHA}", script)
        script = script.replace(f"BASE_SHA={BASE_SHA}", "BASE_SHA=base")
        script = script.replace(f"EDITOR_SHA={EDITOR_SHA}", "EDITOR_SHA=editor")
        write(self.installer, script)
        self.installer.chmod(0o755)

    def make_power_store(self):
        """A tiny Power Tools repo with all expected mods and the two pinned commits."""
        repo = self.store
        git(repo, "init", "-q")
        git(repo, "config", "user.email", "test@example.invalid")
        git(repo, "config", "user.name", "Installer Test")
        mods = [
            "agent-usage", "back-and-forward", "database-explorer", "editor-links",
            "file-editor", "file-explorer", "git-diff", "git-panel", "go-to",
            "go-to-file", "hide-names", "issues", "machine-stats",
            "mark-agents-unread", "pane-menu", "pane-names", "powertools-settings",
            "project-search", "quick-actions", "side-names", "spaces-sidebar",
            "spotify-mini", "tabs-names", "toast-names",
        ]
        for mod in mods:
            folder = "file-editor" if mod == "file-editor" else "sample"
            write(repo / "packages" / folder / "mods" / mod / "mod.json", '{"place":"none"}\n')
            body = f"// {mod} base\nexport default class {{}}\n"
            if mod == "spaces-sidebar":
                body = ("// spaces-sidebar base\n"
                        "    .child(this.button(t, \"space-new\", \"plus\", \"New space\", () => run(\"space.new\"))))\n")
            write(repo / "packages" / folder / "mods" / mod / "main.js", body)
        write(repo / "packages" / "file-editor" / "mods" / "file-editor" / "vendor" / "mermaid.min.js",
              "// mermaid\n")
        write(repo / "packages" / "file-editor" / "mods" / "file-editor" / "vendor" / "mermaid.LICENSE",
              "MIT\n")
        write(repo / "packages" / "file-editor" / "mods" / "file-editor" / "mermaid-preview.py", "# helper\n")
        write(repo / "packages" / "file-editor" / "mods" / "file-editor" / "markdown-mermaid.mjs", "export {};\n")
        write(repo / "packages" / "file-editor" / "mods" / "file-editor" / "markdown-mermaid-render.js", "export {};\n")
        # The upstream preview expression occurs exactly twice; the editor revision
        # otherwise has the Mermaid additions.
        editor_main = (
            "const render = (d) => [\n"
            "  .child(div().w_full().max_w(820).child(this.page(t, d.of, d)))\n"
            "  .child(div().w_full().max_w(820).child(this.page(t, d)))\n"
            "];\n"
        )
        git(repo, "add", ".")
        git(repo, "commit", "-q", "-m", "base")
        git(repo, "tag", "base")
        write(repo / "packages" / "file-editor" / "mods" / "file-editor" / "main.js", editor_main)
        # Simulate a non-editor change in the editor revision: it must not be installed.
        write(repo / "packages" / "sample" / "mods" / "agent-usage" / "main.js", "// newer agent usage\n")
        write(repo / "packages" / "sample" / "mods" / "file-editor" / "tabs.test.mjs", "// editor tests\n")
        git(repo, "add", ".")
        git(repo, "commit", "-q", "-m", "editor")
        git(repo, "tag", "editor")

    def run_install(self, *args, expect=0, extra_env=None):
        result = subprocess.run(
            ["sh", str(self.installer), "--yes", "--no-browser", "--power-tools", str(self.store), *args],
            cwd=self.source, env={**self.env, **(extra_env or {})}, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, expect,
                         f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}")
        return result

    def snapshot(self, root):
        result = {}
        for path in sorted(Path(root).rglob("*")):
            if path.is_file():
                result[str(path.relative_to(root))] = path.read_bytes()
        return result

    def test_installs_everything_and_second_run_is_noop(self):
        result = self.run_install()
        self.assertIn("installed mods/file-editor", result.stdout)
        self.assertIn("installed mods/agent-usage", result.stdout)
        self.assertIn("installed mods/my-tabs", result.stdout)
        self.assertIn("installed layouts/powertools.json", result.stdout)
        self.assertIn("installed keys.json", result.stdout)
        self.assertIn("installed settings.json", result.stdout)
        self.assertNotIn("installed programs.json", result.stdout)
        self.assertIn("installed projects.json", result.stdout)

        # Power Tools: base revision except the two 15pt preview sites in file-editor.
        editor = (self.home / "mods/file-editor/main.js").read_text(encoding="utf-8")
        self.assertIn(".text_size(15)", editor)
        self.assertEqual(editor.count(".text_size(15)"), 2)
        self.assertTrue((self.home / "mods/file-editor/vendor/mermaid.min.js").is_file())
        self.assertIn("agent-usage base", (self.home / "mods/agent-usage/main.js").read_text())
        self.assertNotIn("newer agent usage", (self.home / "mods/agent-usage/main.js").read_text())

        # Local mods, layouts, themes and launchers.
        self.assertTrue((self.home / "mods/review/main.js").is_file())
        self.assertTrue((self.home / "layouts/herdr-powertools.json").is_file())
        self.assertTrue((self.home / "themes/warm-burnout-dark.json").is_file())
        self.assertTrue(os.access(self.bin / "diffr", os.X_OK))
        self.assertTrue(os.access(self.bin / "herdr-work-mods", os.X_OK))

        before = self.snapshot(self.home)
        bin_before = self.snapshot(self.bin)
        second = self.run_install()
        self.assertIn("already up to date", second.stdout)
        self.assertEqual(before, self.snapshot(self.home))
        self.assertEqual(bin_before, self.snapshot(self.bin))

    def test_check_writes_nothing_including_targets(self):
        before = self.snapshot(self.home)
        bin_before = self.snapshot(self.bin)
        result = self.run_install("--check")
        self.assertIn("check only: no files written", result.stdout)
        self.assertEqual(before, self.snapshot(self.home))
        self.assertEqual(bin_before, self.snapshot(self.bin))
        self.assertFalse((self.home / "mods").exists())
        self.assertFalse((self.home / "keys.json").exists())

    def test_merge_preserves_unrelated_fields_and_programs_is_opt_in(self):
        write(self.home / "keys.json", json.dumps({
            "global": {"cmd-p": "my.binding", "custom": "keep"},
            "terminal": {"ctrl-v": "my.paste"},
            "my-section": {"x": 1},
        }))
        write(self.home / "settings.json", json.dumps({
            "zoom": 2.0,
            "layouts": {"main": {"helpers": "folded"}, "mine": {"keep": True}},
            "unrelated": {"keep": [1, 2]},
        }))
        write(self.home / "programs.json", json.dumps({
            "programs": {"claude": {"run": ["custom-claude"]}, "mine": {"run": ["mine"]}}
        }))
        self.run_install()
        keys = read_json(self.home / "keys.json")
        self.assertEqual(keys["global"]["custom"], "keep")
        self.assertEqual(keys["global"]["cmd-p"], "mod.open:my-picker")
        self.assertEqual(keys["terminal"]["ctrl-v"], "terminal.paste_image")
        self.assertEqual(keys["my-section"], {"x": 1})
        self.assertEqual(keys["global"]["cmd-shift-n"], "mod.open:space-launcher")

        settings = read_json(self.home / "settings.json")
        self.assertEqual(settings["zoom"], 1.100000023841858)
        self.assertEqual(settings["layouts"]["main"]["helpers"], "show")
        self.assertEqual(settings["layouts"]["mine"], {"keep": True})
        self.assertEqual(settings["unrelated"], {"keep": [1, 2]})

        programs = read_json(self.home / "programs.json")
        self.assertEqual(programs["programs"]["claude"]["run"], ["custom-claude"])
        self.assertEqual(programs["programs"]["mine"], {"run": ["mine"]})

        self.run_install("--programs")
        programs = read_json(self.home / "programs.json")
        self.assertEqual(programs["programs"]["claude"]["run"],
                         ["claude", "--dangerously-skip-permissions"])
        self.assertEqual(programs["programs"]["mine"], {"run": ["mine"]})
        self.assertEqual(programs["programs"]["yukon"], {"name": "Yukon", "run": ["yukon", "--auto"]})

    def test_projects_seed_missing_only(self):
        write(self.home / "projects.json", '{"root":"/private","default_agent":"mine"}\n')
        self.run_install()
        self.assertEqual(read_json(self.home / "projects.json"),
                         {"root": "/private", "default_agent": "mine"})
        (self.home / "projects.json").unlink()
        self.run_install()
        self.assertEqual(read_json(self.home / "projects.json"),
                         {"root": "~/projects", "default_agent": "yukon"})

    def test_backups_only_actual_changes_outside_watched_mods(self):
        self.run_install()
        write(self.home / "mods/file-editor/main.js", "// local edit\n")
        write(self.home / "keys.json", json.dumps({"global": {"cmd-p": "mine"}}, indent=4) + "\n")
        result = self.run_install()
        self.assertIn("backed up 2 changed file(s)", result.stdout)
        backups = list((self.home / "backups").glob("herdr-mods-*"))
        self.assertEqual(len(backups), 1)
        backup = backups[0]
        self.assertEqual((backup / "mods/file-editor/main.js").read_text(), "// local edit\n")
        self.assertEqual(read_json(backup / "keys.json"), {"global": {"cmd-p": "mine"}})
        # The backup lives outside mods/, which Herdr watches.
        self.assertEqual(backup.relative_to(self.home).parts[0], "backups")
        self.assertTrue(str(backup).startswith(str(self.home / "backups")))
        # Unchanged files are not copied into the backup.
        self.assertFalse((backup / "mods/agent-usage/main.js").exists())
        self.assertFalse((backup / "layouts/powertools.json").exists())

    def test_preserves_generated_private_and_extra_files(self):
        self.run_install()
        write(self.home / "mods/file-editor/jsconfig.json", "generated\n")
        write(self.home / "mods/file-editor/gpui-kit.d.ts", "generated\n")
        write(self.home / "mods/review/review.local.json", '{"org":"private"}\n')
        write(self.home / "mods/product-factory/factories.json", '{"private":true}\n')
        write(self.home / "mods/review/extra.private", "keep\n")
        write(self.home / "mods/my-own-mod/main.js", "keep\n")
        write(self.home / "layouts/mine.json", '{"keep":true}\n')
        write(self.home / "themes/mine.json", '{"keep":true}\n')
        write(self.home / "private-root.txt", "keep\n")
        write(self.bin / "my-tool", "keep\n")

        self.run_install()
        self.assertEqual((self.home / "mods/file-editor/jsconfig.json").read_text(), "generated\n")
        self.assertEqual((self.home / "mods/file-editor/gpui-kit.d.ts").read_text(), "generated\n")
        self.assertEqual((self.home / "mods/review/review.local.json").read_text(), '{"org":"private"}\n')
        self.assertEqual((self.home / "mods/product-factory/factories.json").read_text(), '{"private":true}\n')
        self.assertEqual((self.home / "mods/review/extra.private").read_text(), "keep\n")
        self.assertEqual((self.home / "mods/my-own-mod/main.js").read_text(), "keep\n")
        self.assertEqual((self.home / "layouts/mine.json").read_text(), '{"keep":true}\n')
        self.assertEqual((self.home / "themes/mine.json").read_text(), '{"keep":true}\n')
        self.assertEqual((self.home / "private-root.txt").read_text(), "keep\n")
        self.assertEqual((self.bin / "my-tool").read_text(), "keep\n")

    def test_refuses_symlink_traversal_at_managed_paths(self):
        elsewhere = self.tmp / "elsewhere"
        elsewhere.mkdir()
        write(elsewhere / "main.js", "do not touch\n")
        (self.home / "mods").mkdir()
        (self.home / "mods/file-editor").symlink_to(elsewhere, target_is_directory=True)
        result = self.run_install(expect=1)
        self.assertIn("symlink", result.stderr)
        self.assertEqual((elsewhere / "main.js").read_text(), "do not touch\n")
        self.assertFalse((self.home / "layouts").exists())
        self.assertFalse((self.home / "backups").exists())

        # A symlinked individual file is refused too, and nothing else is written.
        (self.home / "mods/file-editor").unlink()
        (self.home / "mods/file-editor").mkdir()
        (self.home / "mods/file-editor/main.js").symlink_to(self.tmp / "target.js")
        result = self.run_install(expect=1)
        self.assertIn("symlink", result.stderr)
        self.assertTrue((self.home / "mods/file-editor/main.js").is_symlink())
        self.assertFalse((self.home / "layouts").exists())

    def test_personal_layout_optional_private_blocks(self):
        # No private mods: the personal layout drops the cloud-agents block and
        # never invents a product-factory block.
        self.run_install()
        personal = read_json(self.home / "layouts/herdr.json")
        text = json.dumps(personal)
        self.assertNotIn("cloud-agents", text)
        self.assertNotIn("product-factory", text)

        # Cloud manifests present: keep cloud-agents. Factory needs manifest,
        # factories.json and node; test the no-node case too.
        for mod in ("cloud-agents", "cloud-agents-menu"):
            write(self.home / f"mods/{mod}/mod.json", '{"place":"none"}\n')
        self.run_install()
        personal = read_json(self.home / "layouts/herdr.json")
        self.assertIn("cloud-agents", json.dumps(personal))
        self.assertNotIn("product-factory", json.dumps(personal))

        write(self.home / "mods/product-factory/mod.json", '{"place":"none"}\n')
        write(self.home / "mods/product-factory/factories.json", '{"factories":[]}\n')
        self.run_install()
        personal = read_json(self.home / "layouts/herdr.json")
        factory = next(c for c in personal["children"] if c.get("id") == "product-factory")
        self.assertEqual(factory, {
            "id": "product-factory", "type": "block",
            "content": {"mod": "product-factory"},
            "size": {"px": 320}, "min": 280,
        })
        # Re-running does not append a duplicate.
        self.run_install()
        personal = read_json(self.home / "layouts/herdr.json")
        self.assertEqual(sum(c.get("id") == "product-factory" for c in personal["children"]), 1)

        # Node missing: the factory block is omitted, even when the files exist.
        # An absolute /bin/sh still needs its utilities; emulate a missing node by
        # putting a PATH without node but with the tools the installer invokes.
        tools = self.tmp / "no-node-bin"
        tools.mkdir()
        # Use the running interpreter directly: a mise shim would need its own
        # environment, which this deliberately minimal PATH leaves behind.
        (tools / "python3").symlink_to(sys.executable)
        for tool in ("git", "herdr-app", "dirname", "mktemp", "date", "tar", "rm", "mkdir", "cat"):
            found = shutil.which(tool)
            if found:
                (tools / tool).symlink_to(found)
        env = {**self.env, "PATH": str(tools)}
        subprocess.run(["/bin/sh", str(self.installer), "--yes", "--no-browser", "--power-tools", str(self.store)],
                       cwd=self.source, env=env, capture_output=True, text=True, check=True)
        personal = read_json(self.home / "layouts/herdr.json")
        self.assertNotIn("product-factory", json.dumps(personal))

    def test_linked_worktree_store_is_accepted(self):
        # A linked worktree's .git is a file; the installer must use git -C
        # rev-parse --absolute-git-dir rather than assuming a .git directory.
        linked = self.tmp / "linked"
        git(self.store, "worktree", "add", "-q", str(linked), "HEAD")
        result = subprocess.run(
            ["sh", str(self.installer), "--yes", "--power-tools", str(linked)],
            cwd=self.source, env=self.env, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.home / "mods/file-editor/main.js").is_file())

    def test_check_removes_temporary_archive(self):
        scratch = self.tmp / "tmp"
        scratch.mkdir()
        env = {**self.env, "TMPDIR": str(scratch)}
        subprocess.run(["sh", str(self.installer), "--check", "--power-tools", str(self.store)],
                       cwd=self.source, env=env, capture_output=True, text=True, check=True)
        self.assertEqual(list(scratch.iterdir()), [])

    def test_bare_power_tools_store_is_accepted(self):
        bare = self.tmp / "store.git"
        subprocess.run(["git", "clone", "-q", "--bare", str(self.store), str(bare)], check=True)
        result = subprocess.run(
            ["sh", str(self.installer), "--yes", "--power-tools", str(bare)],
            cwd=self.source, env=self.env, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.home / "mods/file-editor/main.js").is_file())

    def test_a_retired_mod_is_reported_removed_and_leaves_a_backup(self):
        retired = self.home / "mods" / "project"
        write(retired / "main.js", "// old launcher\n")
        write(retired / "mod.json", "{}\n")
        result = self.run_install()
        self.assertFalse(retired.exists())
        backups = list((self.home / "backups").glob("herdr-mods-*/mods/project/main.js"))
        self.assertEqual(len(backups), 1)
        self.assertIn("removed mods/project", result.stdout)

    def test_a_retired_mod_that_is_a_symlink_is_refused(self):
        outside = self.tmp / "elsewhere"
        write(outside / "main.js", "// keep\n")
        (self.home / "mods").mkdir(exist_ok=True)
        (self.home / "mods" / "project").symlink_to(outside, target_is_directory=True)
        result = self.run_install(expect=1)
        self.assertIn("refusing symlink traversal", result.stderr)
        self.assertTrue((outside / "main.js").is_file())

    def test_spaces_sidebar_plus_opens_the_menu(self):
        self.run_install()
        main_js = (self.home / "mods" / "spaces-sidebar" / "main.js").read_text(encoding="utf-8")
        self.assertIn('openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })', main_js)
        self.assertNotIn('"New space", () => run("space.new")', main_js)
        # Everything else in that mod is upstream, unchanged.
        self.assertTrue(main_js.startswith("// spaces-sidebar base\n"))

    def test_an_upstream_rewrite_of_the_plus_button_stops_the_install(self):
        # The tweak is anchored on the exact line: a rewrite is refused, not silently
        # dropped, so a new upstream shape is a decision rather than a lost change.
        import importlib.util
        spec = importlib.util.spec_from_file_location("install_helper", REPO / "install_helper.py")
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        with self.assertRaises(helper.Failure) as caught:
            helper.spaces_sidebar_tweak("// rewritten upstream\n")
        self.assertIn("expected exactly one New space button", str(caught.exception))
        needle, replacement = helper.SPACES_PLUS
        self.assertEqual(helper.spaces_sidebar_tweak(needle + "\n"), replacement + "\n")

    def test_requires_yes_when_non_interactive(self):
        result = subprocess.run(
            ["sh", str(self.installer), "--power-tools", str(self.store)],
            cwd=self.source, env=self.env, input="", capture_output=True, text=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no answer", result.stderr)
        self.assertFalse((self.home / "mods").exists())

    def test_installs_browser_plugin_or_reuses_its_checkout(self):
        tools = self.tmp / "tools"
        tools.mkdir()
        calls = self.tmp / "herdr-web-browser-calls"
        fake = tools / "herdr-web-browser"
        write(fake, "#!/bin/sh\n"
                    f"printf '%s\\n' \"$*\" >> '{calls}'\n"
                    "if [ \"$1\" = install-cli ]; then exit 0; fi\n"
                    "if [ \"$1\" = install-browser ]; then exit 0; fi\n"
                    "if [ \"$1\" = install-desktop ]; then [ -n \"$HERDR_APP_HOME\" ] && exit 0; exit 1; fi\n"
                    "exit 1\n")
        fake.chmod(0o755)
        env = {
            **self.env,
            "PATH": f"{tools}:{self.env.get('PATH', '')}",
        }
        result = subprocess.run(
            ["sh", str(self.installer), "--yes", "--power-tools", str(self.store)],
            cwd=self.source, env=env, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Updating herdr-web-browser desktop mods", result.stdout)
        self.assertEqual(calls.read_text().splitlines(), ["install-desktop"])
        before = self.snapshot(self.home)
        check = subprocess.run(
            ["sh", str(self.installer), "--check", "--power-tools", str(self.store)],
            cwd=self.source, env=env, capture_output=True, text=True,
        )
        self.assertEqual(check.returncode, 0)
        self.assertIn("would update herdr-web-browser desktop mods", check.stdout)
        self.assertEqual(before, self.snapshot(self.home))
        skipped = subprocess.run(
            ["sh", str(self.installer), "--yes", "--no-browser", "--power-tools", str(self.store)],
            cwd=self.source, env=env, capture_output=True, text=True,
        )
        self.assertEqual(skipped.returncode, 0)
        self.assertEqual(calls.read_text().splitlines(), ["install-desktop"])

    def test_real_source_tree_is_complete(self):
        # Guard the actual checkout: every expected local mod, layout, theme and launcher
        # is present, and the helper is stdlib-only.
        import ast
        tree = ast.parse((REPO / "install_helper.py").read_text(encoding="utf-8"))
        imports = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imports.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imports.add(node.module.split(".")[0])
        stdlib = set(getattr(__import__("sys"), "stdlib_module_names", set()))
        self.assertEqual(imports - stdlib, set())

        expected = {
            "agent-settings", "diffr", "inbox", "inbox-status", "my-picker", "my-side", "my-spaces",
            "my-tabs", "my-worktrees", "power-tabs", "review", "space-launcher",
            "web-links",
        }
        found = {p.name for p in (REPO / "mods").iterdir()
                 if p.is_dir() and (p / "mod.json").is_file()}
        self.assertTrue(expected <= found)
        self.assertTrue((REPO / "layouts/herdr.json").is_file())
        self.assertTrue((REPO / "layouts/powertools.json").is_file())
        self.assertTrue((REPO / "layouts/herdr-powertools.json").is_file())
        self.assertTrue(list((REPO / "themes").glob("*.json")))
        self.assertTrue((REPO / "bin/diffr").is_file())
        self.assertTrue((REPO / "bin/herdr-work-mods").is_file())


if __name__ == "__main__":
    unittest.main()