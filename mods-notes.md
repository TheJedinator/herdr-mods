# Working on the desktop profile

Edit this checkout, not the installed Herdr home. `install.sh --check` previews the changes. The [README](README.md) identifies the pinned Power Tools revisions and the files that stay local.

- `power-tabs` extends the Power Tools tab strip with review, worktree and diff controls. Keep its editor actions addressed to `file-editor`: Files, Search and the Git panel use the same name.
- `my-tabs` and `my-side` serve the alternate `herdr` layout. The sidebar's `part` prop selects spaces, agents, menus or footer. Worktrees nest under their checkout.
- `review/panel.js` owns the review queue. `mine-list.js` shows authored PRs, `diff.js` opens a PR tab, `checkout.js` opens a worktree and `clones.js` fetches hidden refs without checking out the branch.
- `project/create.js` owns worktree creation; `.worktreeinclude` is a separate Git hook. `my-worktrees` guards worktree removal. `bin/diffr` opens the `diffr` pane beside a terminal.

Run `node --test tests/*.test.mjs` (Node 24+) for mod logic and `python3 -m unittest discover -s tests` for the installer. Use a disposable Herdr home for runtime checks.
