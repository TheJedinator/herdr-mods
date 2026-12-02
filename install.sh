#!/bin/sh
# Install these Herdr mods, the layout, and the diffr launcher into a Herdr home.
#
#   ./install.sh            install into ~/.config/herdr-app (or $HERDR_APP_HOME)
#   ./install.sh --check    report what would change, write nothing
#
# Existing files are backed up beside themselves as <name>.bak-<time>, never
# silently replaced. Re-run after a git pull to update.
set -eu

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
app_home=${HERDR_APP_HOME:-"$HOME/.config/herdr-app"}
bin_dir=${HERDR_BIN_DIR:-"$HOME/.local/bin"}
check_only=
[ "${1:-}" = "--check" ] && check_only=1
stamp=$(date +%Y%m%d%H%M%S)

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

command -v herdr-app >/dev/null 2>&1 || die "herdr-app not found. Open Herdr once first."
[ -f "$app_home/AGENTS.md" ] || die "Open Herdr once before installing ($app_home has no AGENTS.md)."

mods='agent-settings diffr my-picker my-spaces my-tabs my-worktrees project review'

missing=
for m in $mods; do
    [ -f "$here/mods/$m/main.js" ] && [ -f "$here/mods/$m/mod.json" ] || missing="$missing $m"
done
[ -z "$missing" ] || die "incomplete source:$missing"

# Every mod reaches outside its folder; say so before copying.
say "This installs ${mods} and the 'herdr' layout into $app_home."
say "They run programs on your machine:"
say "  git, gh   - worktrees, PR badges, the review queue and PR fetch in diffr"
say "  claude    - review's Guide runs it to write a tour of a pull request"
say "  hc        - starts terminals through herdr-core"
say "They read $app_home/{settings,projects,projects.local}.json and the git repos you open."
[ -n "$check_only" ] || printf 'Continue? [y/N] '
if [ -z "$check_only" ]; then
    read -r answer
    case "$answer" in y|Y|yes|YES) ;; *) die "stopped." ;; esac
fi

backup() {
    [ -e "$1" ] || return 0
    [ -n "$check_only" ] && { say "would back up $1"; return 0; }
    mv -- "$1" "$1.bak-$stamp"
}

for m in $mods; do
    dest="$app_home/mods/$m"
    if [ -L "$dest" ]; then
        die "refusing to overwrite symlink: $dest (remove it and re-run)"
    fi
    if [ -n "$check_only" ]; then
        say "would install mods/$m"
        continue
    fi
    mkdir -p "$dest"
    # Replace contents; keep nothing stale from an older version.
    for old in "$dest"/*; do
        [ -e "$old" ] || continue
        case "${old##*/}" in
            jsconfig.json|*.d.ts) continue ;;  # Herdr generates these
            *.local.json|*.error) continue ;;  # machine-local and generated
        esac
        rm -rf -- "$old"
    done
    rsync -a --exclude='jsconfig.json' --exclude='*.d.ts' "$here/mods/$m/" "$dest/"
    say "installed mods/$m"
done

layout="$app_home/layouts/herdr.json"
if [ -n "$check_only" ]; then
    [ -e "$layout" ] && say "would back up $layout"
    say "would install layouts/herdr.json"
else
    mkdir -p "$app_home/layouts"
    backup "$layout"
    cp "$here/layouts/herdr.json" "$layout"
    say "installed layouts/herdr.json"
fi

if [ -n "$check_only" ]; then
    say "would install $bin_dir/diffr"
else
    mkdir -p "$bin_dir"
    backup "$bin_dir/diffr"
    cp "$here/bin/diffr" "$bin_dir/diffr"
    chmod +x "$bin_dir/diffr"
    say "installed $bin_dir/diffr"
    case ":$PATH:" in
        *":$bin_dir:"*) ;;
        *) say "note: $bin_dir is not on PATH; add it so 'diffr' resolves." ;;
    esac
fi

# Keys are the person's: report what the mods expect, never merge silently.
say ""
say "keys.json in this repo binds:"
say "  cmd-p        mod.open:my-picker"
say "  cmd-shift-n  mod.open:project"
say "Add them to $app_home/keys.json yourself, or press the palette equivalents."
[ -n "$check_only" ] || say "  cmd-shift-r  my-tabs.review
  cmd-shift-g  my-tabs.diff"

if [ -n "$check_only" ]; then
    say ""
    say "check only: nothing written."
    exit 0
fi

say ""
failed=
for m in $mods; do
    herdr-app check "$app_home/mods/$m" >/dev/null 2>&1 || failed="$failed $m"
done
[ -z "$failed" ] || die "these mods failed 'herdr-app check':$failed"
say "checks passed. Switch to the layout with: herdr-app do layout.switch '{\"name\":\"herdr\"}'"
say "Or press cmd-shift-l until it shows."
