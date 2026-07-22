# shellcheck shell=bash
# Shared setup for forge scripts. Sourced, not executed.
# Scripts run on compute, often from git-hook or ssh contexts with a minimal
# environment, so pin PATH to the user profile and system profile first.
# /run/wrappers/bin first: that's where NixOS keeps setuid binaries (sudo).
export PATH="/run/wrappers/bin:/etc/profiles/per-user/$USER/bin:/run/current-system/sw/bin:$PATH"

# Git hooks export GIT_DIR=. (and sometimes GIT_WORK_TREE); any git command
# we run in another directory would resolve against the bare repo and fail.
unset GIT_DIR GIT_WORK_TREE

# NixOS writes host-specific callback settings here. Keep deployment policy
# outside this repository while making it available to Git hook processes.
if [ -r /etc/forge/env ]; then
  # shellcheck disable=SC1091
  source /etc/forge/env
fi

FORGE_DIR="${FORGE_DIR:-$HOME/forge}"
BARE_REPO="${FORGE_BARE_REPO:-$HOME/git/jiggy.git}"
V_BIN="${FORGE_V_BIN:-$HOME/configs/bin/v}"
REVIEW_VM_MEM="${FORGE_REVIEW_VM_MEM:-2G}"
CI_FAST_COMMAND="${FORGE_CI_FAST_COMMAND:-bash scripts/ci/npm_ci_cached.sh && just ci-fast}"
CI_BROWSER_COMMAND="${FORGE_CI_BROWSER_COMMAND:-bash scripts/ci/npm_ci_cached.sh && just ci-browser}"
DEPLOY_HOST="${FORGE_DEPLOY_HOST:-}"
DEPLOY_PATH="${FORGE_DEPLOY_PATH:-}"

mkdir -p "$FORGE_DIR/state" "$FORGE_DIR/logs" "$FORGE_DIR/ci"

# Guest readiness probe: /vm-cache is mounted/chowned by a first-boot
# oneshot after sshd is already up; writable means fully booted.
# shellcheck disable=SC2016
GUEST_READY='for _ in $(seq 1 120); do [ -w /vm-cache/tmp ] && break; sleep 1; done; [ -w /vm-cache/tmp ]'

sanitize() {
  printf '%s' "$1" | sed 's/[^A-Za-z0-9_.-]/-/g'
}

state_file() {
  echo "$FORGE_DIR/state/$(sanitize "$1").state"
}

# write_state <branch> <sha> <status> <log-path> [started-epoch]
write_state() {
  local branch="$1" sha="$2" status="$3" log="$4" started="${5:-}"
  local file
  file="$(state_file "$branch")"
  {
    echo "branch=$branch"
    echo "sha=$sha"
    echo "status=$status"
    echo "log=$log"
    [ -z "$started" ] || echo "started=$started"
    echo "updated=$(date +%s)"
  } >"$file.tmp"
  mv "$file.tmp" "$file"
}

read_state() {
  local file
  file="$(state_file "$1")"
  [ -f "$file" ] && cat "$file"
}
