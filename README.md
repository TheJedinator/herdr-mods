# Herdr profile

Install the `powertools` desktop layout on stock Herdr without chezmoi. It combines a file explorer, a Mermaid-capable editor, project search, Git, a PR review panel and a worktree panel. The personal `herdr` layout and the alternate `herdr-powertools` layout are included too.

## Install on macOS

Open Herdr once. Put `herdr-app`, `hc`, `git` and `python3` on `PATH`. Install `ripgrep` for search, a local Chrome or Chromium for Mermaid, and JetBrainsMono Nerd Font Mono for the profile's typography. PR actions use an authenticated `gh`; agent actions need their respective CLIs. No credentials come with the profile.

```sh
git clone https://github.com/TheJedinator/herdr-mods.git
cd herdr-mods
./install.sh --check
./install.sh
herdr-app do layout.switch '{"name":"powertools"}'
```

Run the installer again to update. Use `HERDR_APP_HOME` and `HERDR_BIN_DIR` to target a separate initialized home and launcher directory. `--programs` opts in to the original agent commands: **they bypass interactive permission checks**. Omit it on a shared or untrusted machine. The installer does not switch layouts or import spaces, credentials or drafts. Do not let a second installer or chezmoi sync over the same files.

## Browser plugin

`web-links` depends on [`herdr-web-browser`](https://github.com/MattJColes/herdr-web-browser). `install.sh` installs it: when the CLI is absent it clones the repo to `HERDR_WEB_BROWSER_DIR` (default `~/projects/herdr-web-browser`), builds it with `cargo`, runs `install-cli`, `install-browser` and `install-desktop` against this Herdr home. When the CLI is already present, it only runs `install-desktop` to refresh the desktop mods. Pass `--no-browser` to skip it. The agent instructions need a separate opt-in:

```sh
herdr-web-browser install-agents
```

The profile ships the `web-links` mod and adds it to all three layouts' `link_handlers` after `editor-links`. It sends Cmd-clicked (Ctrl-clicked elsewhere) `localhost`, `127.0.0.1`, `0.0.0.0`, `[::1]`, `*.localhost`, `192.168.x.x` and `10.x.x.x` URLs to `herdr-web-browser --owner <terminal> open <url> --show`, so each terminal gets its own browser tab and the live view opens beside the clicked pane. Other links keep Herdr's normal opener. Herdr's link handlers only fire on its own link-click gesture: Cmd-click on macOS, Ctrl-click elsewhere. Herdr ignores Shift for links and does not pass modifier state to handlers, so Ctrl+Shift-click cannot trigger this handler.

## What the working installation contains

| Owner | Contents |
|---|---|
| Stock Herdr | Window, core, stock mods and layouts, generated typings. Baseline: Herdr Desktop 0.1.21 on macOS. |
| This profile | `power-tabs`, `my-side`, `my-tabs`, `space-launcher`, `agent-settings`, `my-worktrees`, `review`, `diffr`, `my-picker`, `web-links`, `inbox`, `inbox-status`; three layouts; four Warm Burnout themes; keys, settings and project defaults. `my-picker` is a clone of Herdr's picker with ⌘P bound to it: spaces that need you and spaces whose agents finished sort first, tabs inside a space follow the same order, and the list opens on the first finished or blocked agent. `my-spaces` remains for older setups; no active layout uses it. |
| [Power Tools fork](https://github.com/TheJedinator/herdr-powertools) | Twenty-four mods from `a0c2085ee62c8391ea0bd6a565bce9e6c076dadc` (upstream `main` plus OMP, Pi and Yukon usage). `file-editor` comes from `3f2e36c3d104776aba3622766cb68508e5812463`, with 15-point text in both previews. Uses the upstream Agent Usage settings panel in place of the old Power Tools Settings usage tab. |
| Local machine | Projects, org and team filters, agent credentials, Spotify account, checkout contents, private work mods and `factories.json`. Restore those separately. |

The active layout uses transparent Warm Burnout Dark or Warm Burnout Light, with opaque terminals so text keeps its contrast on `#1a1510`. Spotify Mini sizes its own block: 32 pixels when idle and 320 when it has a track. Keep that behaviour rather than copying a moment of playback from generated layout state.

**Inbox.** ⌘⌥I or the tab bar opens one list of what needs you: blocked and finished agents, failed CI on your branches' PRs, review requests, and (when enabled) Slack asks. `inbox-status` is the only fetcher; it polls `gh` every 3 minutes and copies a blocked agent's last screen lines with `hc read`. Slack is off by default. Turn it on in `~/.config/herdr-app/inbox.json`: the sweep runs headless through `llm.harness` (`yukon` or `pi`) and `llm.model`, using MCPLocker's `slackv2/messaging` tools. Keep the prompt read-only; MCPLocker does not restrict invoke targets per run. The file is read each minute.

Not part of the active layout: the separately installed package-manager dialog (`pkg`), the superseded `my-prs` mod (its active replacement is `review`), and the private `cloud-agents`, `cloud-agents-menu` and `product-factory` integration. Do not copy installed/generated metadata, per-mod storage, backups, sockets, tab history or `shared.json` to reproduce the layout. They can contain private paths, repos and review drafts.

## Try it

Open a Git checkout in a Herdr space. Open a Markdown file from Files. Press **⌘⇧V** or choose **Preview to the Side** to render a fenced `mermaid` block. **⌘⇧F** opens project search; **⌘⇧R** shows review; **⌘⇧G** opens the diff beside the terminal. Use **Worktrees** on the tab bar for the current checkout. A diagram is a picture in preview; select or copy its text from the source editor.

**Open a local site in the browser pane.** Start the dev server, then Cmd-click a `localhost` or LAN URL in the terminal. The `herdr-web-browser` live view opens beside that pane. Use `herdr-web-browser open <url> --show` or **+ → Browser** to open it directly, and `herdr-web-browser stop` to shut it down.

**Find a pull request.** ⌘⇧R opens three lists. **Mine** groups your open PRs by whose move it is: comments to answer, failing checks (by name) and requested changes come first. **To review** sorts requests by what they ask of you: PRs with new commits since your review, requests that name you, then teammates' PRs. Code-owner requests from other teams, failing checks, approved PRs, drafts and bots fold to a counted line. **This repo** lists every open PR in the shown checkout. Stacked PRs sit under the PR they build on. Type `#123`, `repo#123` or a pull link in the filter and press Enter to open any PR.

**Review a pull request.** Choose a PR from any list. A new review opens in your current space; selecting the same PR resumes its tab. Use **Overview** for the description, **Files** for code and **Threads** for feedback. Threads with the latest replies appear first. Expand a finding to read its replies, jump to the diff or resolve it. Choose **Unresolved** to see only open threads. **Back to queue**, worktree actions and, on your own PR, **Merge when ready** (auto-merge) are under **⋯**.

In **Files**, select a line or Shift-click a range. **Add to review** saves a draft; **Post now** publishes it immediately. Mark files reviewed as you go. **Finish review** lets you check the drafts and choose whether to comment, approve or request changes before submitting.

## Machine-local configuration

- `projects.json` provides `root` and `default_agent`; the shipped default agent is `yukon`. Choose an installed program in Agent settings. `projects.local.json` optionally adds a `branch_prefix` and per-checkout `projects` entries such as `{"path":"~/projects/example","setup":"./bin/setup-worktree"}`. Without it there is no per-project setup command.
- Existing Git hooks still run when Git creates a worktree. This installer does not change global Git configuration. If a project uses `.worktreeinclude` to copy ignored local files to new worktrees, restore its `post-checkout` hook separately; Herdr itself does not implement it.
- `review.local.json` optionally sets `org`, `teams` and `compass_login`. Without an org the review queue uses the current GitHub checkout. Restore this file locally for an organization-wide queue. `gh` authentication is separate.
- `bin/herdr-work-mods /path/to/trusted/integration` installs optional private mods from a checkout you provide. Without them the personal `herdr` layout omits their blocks; the active `powertools` layout does not depend on them. Keep any `factories.json` local.
- `programs.json` is optional. Keep existing program definitions or explicitly install the permissive personal commands with `--programs`.

## Licence

MIT for the personal code, except as listed in [NOTICE](NOTICE). Power Tools and its bundled dependencies retain their own licences.
