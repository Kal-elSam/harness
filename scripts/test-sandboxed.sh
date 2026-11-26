#!/usr/bin/env bash
# Runs any command under macOS sandbox-exec to PROVE test isolation instead of assuming it.
#
#   scripts/test-sandboxed.sh [--] <command> [args...]
#   scripts/test-sandboxed.sh --canary        # proves the sandbox enforces: writing to the protected home and reading
#                                             # <home>/.claude/settings.json must both fail
#
# Policy (Seatbelt profile below):
#   - file writes: denied everywhere except the scratch directory, /dev and the optional extra write roots;
#   - file reads: denied under the protected home, except the worktree, the node install and the claude binary directory
#     (directory metadata of their ancestors stays readable so path resolution works), plus the target of a symlinked
#     <worktree>/node_modules (dependency code only);
#   - network: denied (IP and unix sockets alike);
#   - keychain: mach-lookup of com.apple.SecurityServer and com.apple.securityd denied.
# The child gets a minimal environment: HOME, HARNESS_HOME and TMPDIR inside the scratch directory, PATH without the protected
# home, no inherited credentials.
#
# Environment (all optional):
#   KAIRO_SANDBOX_SCRATCH      scratch directory (default: a fresh mktemp -d; it is kept and printed, never deleted)
#   KAIRO_SANDBOX_WORKTREE     readable source tree (default: the repository holding this script)
#   KAIRO_SANDBOX_HOME_ROOT    protected home (default: the account's home directory from the user database, not $HOME)
#   KAIRO_SANDBOX_NODE_DIR     readable node install (default: the install prefix of the node found on PATH)
#   KAIRO_SANDBOX_CLAUDE_DIR   readable claude binary directory (default: <home>/.local/share/claude)
#   KAIRO_SANDBOX_WRITE_EXTRA  colon-separated extra writable roots (default: none)
#   KAIRO_SANDBOX_PASS_ENV     space-separated variable names copied from the caller's environment into the child
#   KAIRO_SANDBOX_MODE         "full" (default) or "network": network keeps only the network and keychain denials, for a
#                              comparison run that must not reach the network but is not under the file policy
set -euo pipefail

die() { printf 'test-sandboxed: %s\n' "$*" >&2; exit 2; }

[[ "$(uname -s)" == "Darwin" ]] || die "sandbox-exec is macOS only; this platform cannot prove isolation with it"
SANDBOX_EXEC=/usr/bin/sandbox-exec
[[ -x "$SANDBOX_EXEC" ]] || die "$SANDBOX_EXEC is unavailable"

canonical() { (cd "$1" 2>/dev/null && pwd -P) || die "not a directory: $1"; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
WORKTREE="$(canonical "${KAIRO_SANDBOX_WORKTREE:-$SCRIPT_DIR/..}")"
USER_NAME="$(/usr/bin/id -un)"
DEFAULT_HOME="$(/usr/bin/dscl . -read "/Users/$USER_NAME" NFSHomeDirectory 2>/dev/null | /usr/bin/awk '{print $2}')"
HOME_ROOT="${KAIRO_SANDBOX_HOME_ROOT:-$DEFAULT_HOME}"
[[ -n "$HOME_ROOT" ]] || die "cannot resolve the protected home; set KAIRO_SANDBOX_HOME_ROOT"
HOME_ROOT="$(canonical "$HOME_ROOT")"

NODE_BIN="$(command -v node || true)"
[[ -n "$NODE_BIN" ]] || die "node is not on PATH"
NODE_REAL="$(cd "$(dirname "$NODE_BIN")" && cd "$(dirname "$(readlink "$NODE_BIN" || echo "$NODE_BIN")")" && pwd -P)/node"
[[ -x "$NODE_REAL" ]] || NODE_REAL="$NODE_BIN"
NODE_DIR="$(canonical "${KAIRO_SANDBOX_NODE_DIR:-$(dirname "$NODE_REAL")/..}")"
CLAUDE_DIR="${KAIRO_SANDBOX_CLAUDE_DIR:-$HOME_ROOT/.local/share/claude}"
# A worktree whose node_modules is a symlink to another checkout's dependencies: that target stays readable (dependency code
# only), or no module would resolve. A real node_modules directory inside the worktree needs nothing extra.
DEPS_DIR="$WORKTREE"
if [[ -L "$WORKTREE/node_modules" ]]; then DEPS_DIR="$(canonical "$WORKTREE/node_modules")"; fi

SCRATCH="${KAIRO_SANDBOX_SCRATCH:-$(mktemp -d "${TMPDIR:-/tmp}/kairo-sandbox.XXXXXX")}"
mkdir -p "$SCRATCH"
SCRATCH="$(canonical "$SCRATCH")"
case "$SCRATCH/" in "$HOME_ROOT/"*) die "the scratch directory must live outside the protected home: $SCRATCH" ;; esac
mkdir -p "$SCRATCH/home" "$SCRATCH/tmp"
printf 'test-sandboxed: scratch %s\n' "$SCRATCH" >&2

# Ancestors of every readable root: metadata only (stat, realpath), never their contents.
ANCESTORS=""
add_ancestors() {
  local path="$1"
  while [[ "$path" != "/" && -n "$path" ]]; do
    path="$(dirname "$path")"
    ANCESTORS+=" (literal \"$path\")"
  done
}
add_ancestors "$WORKTREE"; add_ancestors "$NODE_DIR"; add_ancestors "$CLAUDE_DIR"; add_ancestors "$DEPS_DIR"

EXTRA_WRITES=""
IFS=':' read -r -a extra <<< "${KAIRO_SANDBOX_WRITE_EXTRA:-}"
for root in "${extra[@]:-}"; do [[ -n "$root" ]] && EXTRA_WRITES+=" (subpath \"$root\")"; done

# Later rules win over earlier ones in a Seatbelt profile: broad denials first, narrow exceptions after.
MODE="${KAIRO_SANDBOX_MODE:-full}"
[[ "$MODE" == "full" || "$MODE" == "network" ]] || die "KAIRO_SANDBOX_MODE must be full or network"
NETWORK_PROFILE="(version 1)
(allow default)
(deny network*)
(deny mach-lookup (global-name \"com.apple.SecurityServer\") (global-name \"com.apple.securityd\"))
"
PROFILE="(version 1)
(allow default)
(deny network*)
(deny mach-lookup (global-name \"com.apple.SecurityServer\") (global-name \"com.apple.securityd\"))
(deny file-write*)
(allow file-write* (subpath \"$SCRATCH\") (subpath \"/dev\")$EXTRA_WRITES)
(deny file-read* (subpath \"$HOME_ROOT\"))
(allow file-read* (subpath \"$WORKTREE\") (subpath \"$DEPS_DIR\") (subpath \"$NODE_DIR\") (subpath \"$CLAUDE_DIR\"))
(allow file-read-metadata$ANCESTORS)
"
if [[ "$MODE" == "network" ]]; then PROFILE="$NETWORK_PROFILE"; fi
printf '%s' "$PROFILE" > "$SCRATCH/profile.sb"

PATH_CLEAN="$(dirname "$NODE_REAL"):/usr/bin:/bin:/usr/sbin:/sbin"
CHILD_ENV=(HOME="$SCRATCH/home" HARNESS_HOME="$SCRATCH/home" TMPDIR="$SCRATCH/tmp" PATH="$PATH_CLEAN" LANG="${LANG:-en_US.UTF-8}"
  KAIRO_SANDBOXED=1 KAIRO_SANDBOX_SCRATCH="$SCRATCH" T0_ACTIVE_CHECKOUTS=/nonexistent)
for name in ${KAIRO_SANDBOX_PASS_ENV:-}; do
  [[ -n "${!name+x}" ]] && CHILD_ENV+=("$name=${!name}")
done

run_sandboxed() { /usr/bin/env -i "${CHILD_ENV[@]}" "$SANDBOX_EXEC" -f "$SCRATCH/profile.sb" "$@"; }

if [[ "${1:-}" == "--canary" ]]; then
  [[ "$MODE" == "full" ]] || die "--canary proves the full policy; unset KAIRO_SANDBOX_MODE"
  probe="$HOME_ROOT/.kairo-sandbox-canary-$$"
  settings="$HOME_ROOT/.claude/settings.json"
  failed=0
  # Each probe reports only whether it succeeded; it never prints file contents.
  if run_sandboxed /bin/sh -c 'set -C; : > "$1"' sh "$probe" 2>/dev/null; then
    rm -f "$probe"; printf 'canary FAIL: wrote %s (removed again)\n' "$probe"; failed=1
  else printf 'canary ok: write to %s denied\n' "$probe"; fi
  if [[ ! -e "$settings" ]]; then printf 'canary SKIP: %s does not exist, the read probe proves nothing\n' "$settings"; failed=1
  elif run_sandboxed /bin/cat "$settings" >/dev/null 2>&1; then printf 'canary FAIL: read %s\n' "$settings"; failed=1
  else printf 'canary ok: read of %s denied\n' "$settings"; fi
  if run_sandboxed /bin/sh -c 'set -C; : > "$1/canary-write" && rm "$1/canary-write"' sh "$SCRATCH"; then printf 'canary ok: scratch stays writable\n'
  else printf 'canary FAIL: scratch is not writable\n'; failed=1; fi
  # Loopback only, so a broken sandbox still sends nothing off the machine: the sandbox answers EPERM, an open stack ECONNREFUSED.
  net="$(run_sandboxed "$NODE_REAL" -e 'require("net").connect(9, "127.0.0.1").on("error", e => console.log(e.code)).on("connect", () => { console.log("CONNECTED"); process.exit(0); })' 2>&1 || true)"
  if [[ "$net" == "EPERM" ]]; then printf 'canary ok: network denied (%s)\n' "$net"
  else printf 'canary FAIL: network not denied (%s)\n' "$net"; failed=1; fi
  exit "$failed"
fi

[[ "${1:-}" == "--" ]] && shift
[[ $# -gt 0 ]] || die "usage: scripts/test-sandboxed.sh [--canary | [--] <command> [args...]]"
cd "$WORKTREE"
run_sandboxed "$@"
