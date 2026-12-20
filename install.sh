#!/bin/sh
# Install this Herdr profile into a Herdr home, from a fresh clone if need be.
#
#   ./install.sh --check                    report what would change, write nothing
#   ./install.sh --yes                      install without the confirmation prompt
#   ./install.sh --programs                 also merge the permissive agent commands
#   ./install.sh --power-tools PATH         use an offline checkout or bare Git store
#                                           (both pinned SHAs must be present)
#   ./install.sh --no-browser               skip the herdr-web-browser plugin install
#
# HERDR_APP_HOME (default ~/.config/herdr-app) and HERDR_BIN_DIR (default ~/.local/bin)
# choose the targets. Existing files that change are copied under
# $HERDR_APP_HOME/backups/herdr-mods-<timestamp>/, outside Herdr's watched mod folders.
BASE_SHA=701ae4dee9ce77b16dc1e5bd4b8b31784f5ac1bf
EDITOR_SHA=834d9e4331ee45ab4d53ad7a82d91773ce448208
POWERTOOLS_URL=https://github.com/TheJedinator/herdr-powertools.git
BROWSER_URL=https://github.com/MattJColes/herdr-web-browser.git

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
app_home=${HERDR_APP_HOME:-"$HOME/.config/herdr-app"}
bin_dir=${HERDR_BIN_DIR:-"$HOME/.local/bin"}
check_only=
assume_yes=
programs=
power_tools=
skip_browser=
browser_dir=${HERDR_WEB_BROWSER_DIR:-"$HOME/projects/herdr-web-browser"}
usage() {
    cat <<'EOF'
Usage: ./install.sh [--check] [--yes] [--programs] [--power-tools PATH] [--no-browser]

  --check              report what would change; write nothing
  --yes                install without asking (required for non-interactive use)
  --programs           merge programs.json (agent commands that skip approvals)
  --power-tools PATH   offline Git checkout or bare store containing both pinned SHAs
  --no-browser         skip cloning, building and installing herdr-web-browser

Environment:
  HERDR_APP_HOME        Herdr home (default ~/.config/herdr-app)
  HERDR_BIN_DIR         launcher directory (default ~/.local/bin)
  HERDR_WEB_BROWSER_DIR herdr-web-browser checkout (default ~/projects/herdr-web-browser)
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --check) check_only=1 ;;
        --yes|-y) assume_yes=1 ;;
        --programs) programs=1 ;;
        --no-browser) skip_browser=1 ;;
        --power-tools)
            [ $# -ge 2 ] || { echo 'error: --power-tools needs a path' >&2; exit 2; }
            power_tools=$2
            shift
            ;;
        --power-tools=*) power_tools=${1#*=} ;;
        -h|--help) usage; exit 0 ;;
        *)
            echo "error: unknown argument: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
    shift
done

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

command -v python3 >/dev/null 2>&1 || die "python3 is required"
command -v git >/dev/null 2>&1 || die "git is required"
command -v herdr-app >/dev/null 2>&1 || die "herdr-app not found. Open Herdr once first."
[ -f "$here/install_helper.py" ] || die "incomplete source: install_helper.py"
[ -d "$here/mods" ] || die "incomplete source: mods/"
[ -d "$here/layouts" ] || die "incomplete source: layouts/"
[ -f "$app_home/AGENTS.md" ] || die "Open Herdr once before installing ($app_home has no AGENTS.md)."

stage=$(mktemp -d "${TMPDIR:-/tmp}/herdr-mods-install.XXXXXX") || die "cannot create a temporary directory"
trap 'rm -rf "$stage"' EXIT HUP INT TERM

export_rev() {
    # archive into a file first: a pipeline's exit status is only tar's in POSIX sh.
    git --git-dir="$store" archive --format=tar "$1" -- $2 > "$stage/archive.tar" \
        || die "could not read revision $1 from $store"
    tar -xf "$stage/archive.tar" -C "$stage/$3" || die "could not unpack revision $1"
}
mkdir -p "$stage/base" "$stage/editor"

if [ -n "$power_tools" ]; then
    [ -d "$power_tools" ] || die "not a Power Tools Git store: $power_tools"
    git_dir=$(git -C "$power_tools" rev-parse --absolute-git-dir 2>/dev/null) \
        || die "not a Git checkout or bare store: $power_tools"
    # A linked worktree's --absolute-git-dir holds its HEAD but shares objects and
    # refs with the common dir, where an offline mirror keeps the pinned revisions.
    store=$(git --git-dir="$git_dir" rev-parse --git-common-dir 2>/dev/null) || store=$git_dir
    case "$store" in
        /*) ;;
        *) store=$(CDPATH='' cd -- "$git_dir/$store" 2>/dev/null && pwd -P) || store=$git_dir ;;
    esac
    git --git-dir="$store" cat-file -e "$BASE_SHA^{commit}" 2>/dev/null || die "$power_tools lacks base revision $BASE_SHA"
    git --git-dir="$store" cat-file -e "$EDITOR_SHA^{commit}" 2>/dev/null || die "$power_tools lacks editor revision $EDITOR_SHA"
else
    store=$stage/store.git
    git init --bare -q "$store" || die "cannot create the temporary Power Tools store"
    say "Fetching Power Tools revisions from $POWERTOOLS_URL"
    git --git-dir="$store" fetch -q --depth=1 "$POWERTOOLS_URL" "$BASE_SHA" "$EDITOR_SHA" \
        || die "could not fetch the pinned Power Tools revisions"
fi
export_rev "$BASE_SHA" packages base
export_rev "$EDITOR_SHA" packages/file-editor/mods/file-editor editor

[ -d "$stage/base/packages" ] || die "base revision has no packages"
[ -f "$stage/editor/packages/file-editor/mods/file-editor/main.js" ] || die "editor revision has no file-editor"

helper="$here/install_helper.py"
set -- "$helper" --repo "$here" --app-home "$app_home" --bin-dir "$bin_dir" \
    --base-packages "$stage/base/packages" \
    --editor-mod "$stage/editor/packages/file-editor/mods/file-editor" \
    --stamp "$(date +%Y%m%d%H%M%S)"
[ -z "$check_only" ] || set -- "$@" --check
[ -z "$programs" ] || set -- "$@" --programs

if [ -n "$check_only" ]; then
    python3 "$@" || exit $?
    if [ -z "$skip_browser" ]; then
        if command -v herdr-web-browser >/dev/null 2>&1; then
            say "would update herdr-web-browser desktop mods"
        elif [ -d "$browser_dir/.git" ]; then
            say "would build $browser_dir and install herdr-web-browser"
        else
            say "would clone herdr-web-browser into $browser_dir and install it"
        fi
    fi
    exit 0
fi

say "This installs the profile's mods, layouts, themes and launchers into:"
say "  Herdr home: $app_home"
say "  launchers:  $bin_dir"
say "The mods run git, gh, claude, node, python3 and hc, and read the Git repos you open."
say "Existing changed files are backed up under $app_home/backups/."
say "No layout is switched and no private local files are removed."
if [ -z "$assume_yes" ]; then
    printf 'Continue? [y/N] '
    read -r answer || die "no answer; re-run with --yes"
    case "$answer" in
        y|Y|yes|YES) ;;
        *) die "stopped." ;;
    esac
fi

python3 "$@" || exit $?

if [ -z "$skip_browser" ]; then
    if command -v herdr-web-browser >/dev/null 2>&1; then
        say "Updating herdr-web-browser desktop mods"
        HERDR_APP_HOME="$app_home" herdr-web-browser install-desktop \
            || die "herdr-web-browser install-desktop failed"
    else
        if [ ! -d "$browser_dir/.git" ]; then
            if [ -e "$browser_dir" ]; then
                die "$browser_dir exists but is not a herdr-web-browser checkout"
            fi
            mkdir -p "$(dirname "$browser_dir")" || die "cannot create $(dirname "$browser_dir")"
            say "Cloning herdr-web-browser into $browser_dir"
            git clone --depth=1 "$BROWSER_URL" "$browser_dir" || die "could not clone herdr-web-browser"
        fi
        command -v cargo >/dev/null 2>&1 || die "cargo is required to build herdr-web-browser (set up Rust, then re-run)"
        say "Building herdr-web-browser"
        (cd "$browser_dir" && cargo build --release) || die "could not build herdr-web-browser"
        "$browser_dir/target/release/herdr-web-browser" install-cli \
            || die "herdr-web-browser install-cli failed"
        herdr-web-browser install-browser || die "herdr-web-browser install-browser failed"
        HERDR_APP_HOME="$app_home" herdr-web-browser install-desktop \
            || die "herdr-web-browser install-desktop failed"
    fi
fi

case ":$PATH:" in
    *":$bin_dir:"*) ;;
    *) say "note: $bin_dir is not on PATH; add it so 'diffr' resolves." ;;
esac

say ""
say "Switch to the profile layout with:"
say "  herdr-app do layout.switch '{\"name\":\"powertools\"}'"
say "or press cmd-shift-l until it shows."