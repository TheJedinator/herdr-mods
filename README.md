# herdr-mods

Personal [Herdr](https://herdr.dev) mods and a layout, shareable and clear enough to adapt.

Herdr's own layouts and mods are read-only. These are copies and variants of them, so they
are plain files you can read, copy, and change.

## What is here

```
mods/
  my-tabs/          tab bar with Files, Changes, Worktrees and Diff buttons
  my-spaces/        sidebar: spaces, worktrees nested under their checkout, PR badges
  my-picker/        cmd-p space picker: name, location, branch, agent state, frecency
  my-worktrees/     worktree inventory and guarded removal, with merge badges
  project/          worktree dialog: pick repo, name branch, choose agent
  agent-settings/   which agent new worktrees start with
  diffr/            pull-request style review pane for one repo
  review/           pull request queue and review tab: org or repo scope, guides, comments
layouts/herdr.json  a window: sidebar, tabs, panes, right side panel stack
bin/diffr           launcher that splits a diffr pane beside an agent's pane
keys.json           the keys these mods expect
install.sh          copy files into a Herdr home, with backups
```

## Requirements

- Herdr, with `herdr-app` on `PATH`.
- `git`. Pull request badges and `diffr <pr>` also need `gh`, signed in.
- `python3` for `bin/diffr`.
- `claude` for `review`'s Guide, which reads a pull request and writes a tour of it.
- Herdr's own shipped mods for the surrounding window: `workspace-chrome`,
  `workspace-status`, `files`, `changes`, `pane`, `agents`, `menu`, `new-menu`.

## Install

```sh
git clone git@github.com:TheJedinator/herdr-mods.git
cd herdr-mods
./install.sh --check   # list what would change
./install.sh           # copy, with a prompt and backups
```

It writes into `~/.config/herdr-app` (or `$HERDR_APP_HOME`) and `~/.local/bin`. Existing
files are renamed to `<name>.bak-<time>`, never overwritten. Re-run after `git pull` to
update; the script replaces each mod folder's contents and keeps its `*.local.json`.

Then switch the layout:

```sh
herdr-app do layout.switch '{"name":"herdr"}'
```

Keys are not merged. Copy what you want from `keys.json` into your own
`~/.config/herdr-app/keys.json`. `cmd-p`, `cmd-shift-n`, `cmd-shift-r` and `cmd-shift-g`
are the four the layout is built around.

## Machine-local settings

The mods read these files when present. Nothing in the repo depends on them.

- `~/.config/herdr-app/projects.local.json` — checkout root, branch prefix, per-repo setup:

  ```json
  {
    "branch_prefix": "dev",
    "projects": [{ "path": "~/projects/example", "setup": "./bin/setup-worktree" }]
  }
  ```

- `~/.config/herdr-app/projects.json` — `default_agent`, written by `agent-settings`.
- `~/.config/herdr-app/settings.json` — `worktrees.directory` (default `~/.herdr/worktrees`).
- `~/.config/herdr-app/programs.json` — per-agent launch flags.
- `~/.config/herdr-app/review.local.json` — the review queue's scope:

  ```json
  { "org": "your-org", "teams": ["your-org/your-team"] }
  ```

  Without it, `review` only works inside a checkout that has a GitHub remote.

## Adapting

Point an agent at this repo and ask for a change. Useful facts:

1. A mod is a folder under `mods/` with `main.js` and `mod.json`. Saving a file reloads
   every copy in place.
2. Imports come from `"herdr"`, `"gpui-kit"` and `"gpui-base"`; nothing is bundled.
   `~/.config/herdr-app/AGENTS.md` documents the API, and Herdr writes `*.d.ts` files into
   each mod folder on first load, so an agent gets types for free.
3. Verify a mod without opening the window: `herdr-app check ~/.config/herdr-app/mods/<name>`.
4. Assets are referenced from the Herdr home: `svg("mods/<name>/icon.svg")`.
5. The layout refers to mods by folder name in `"content": {"mod": "..."}`. Rename a mod and
   update the layout.
6. Binding a key to a mod command needs both `mod.json` (nothing) and `keys.json`
   (`"<mod>.<command>"`), and the mod must be listening with `nextCommand()`.

Rename mods if they clash with yours. `my-tabs`, `my-spaces` and `diffr` are clones of
Herdr's shipped `tabs`, `spaces` and `changes`; the `cloned_from` field in their
`mod.json` records that.

## Licence

MIT for this repo, except the files listed in [NOTICE](NOTICE): `my-spaces` and `my-tabs`
carry Apache-2.0 code from Herdr's shipped mods, and `diffr` is Apache-2.0 code from
Herdr's `changes` via `vytasgavelis/herdr-reviewer` (MIT). Keep both notices if you
redistribute.
