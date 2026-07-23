# shellcheck shell=bash
# Shared setup for forge scripts. Sourced, not executed.
# Scripts run on compute, often from git-hook or ssh contexts with a minimal
# environment, so pin PATH to the user profile and system profile first.
# /run/wrappers/bin first: that's where NixOS keeps setuid binaries (sudo).
export PATH="/run/wrappers/bin:/etc/profiles/per-user/$USER/bin:/run/current-system/sw/bin:$PATH"

# A bare repo records its narrow forge registration in local git config.
# Read it before clearing the hook environment. Direct CLI use defaults to
# Jiggy unless FORGE_REPOSITORY selects Workgraph.
hook_repository="$(git config --local --get forge.repository 2>/dev/null || true)"
repository_registration="${FORGE_REPOSITORY:-${hook_repository:-jiggy}}"
caller_forge_dir="${FORGE_DIR:-}"
caller_bare_repo="${FORGE_BARE_REPO:-}"

# Git hooks export GIT_DIR=. (and sometimes GIT_WORK_TREE); any later git
# command in another directory would resolve against the bare repo and fail.
unset GIT_DIR GIT_WORK_TREE

# NixOS writes host-specific Jiggy callback settings here. Keep host policy
# outside this repository while making it available to Git hook processes.
if [ -r /etc/forge/env ]; then
  # shellcheck disable=SC1091
  source /etc/forge/env
fi
FORGE_REPOSITORY="$repository_registration"

case "$FORGE_REPOSITORY" in
  jiggy)
    FORGE_DIR="${FORGE_DIR:-$HOME/forge}"
    BARE_REPO="${FORGE_BARE_REPO:-$HOME/git/jiggy.git}"
    CI_KIND="jiggy"
    ENABLE_REVIEW=1
    MIRROR_REQUIRED=0
    DEPLOY_HOST="${FORGE_DEPLOY_HOST:-}"
    DEPLOY_PATH="${FORGE_DEPLOY_PATH:-}"
    ;;
  workgraph)
    FORGE_DIR="${FORGE_WORKGRAPH_DIR:-${caller_forge_dir:-$HOME/forge-workgraph}}"
    BARE_REPO="${FORGE_WORKGRAPH_BARE_REPO:-${caller_bare_repo:-$HOME/git/workgraph.git}}"
    CI_KIND="workgraph"
    ENABLE_REVIEW=0
    MIRROR_REQUIRED=1
    # Workgraph has no host deployment callback. Its deploy is the mirror.
    DEPLOY_HOST=""
    DEPLOY_PATH=""
    ;;
  *)
    echo "forge: unknown repository registration: $FORGE_REPOSITORY" >&2
    return 1 2>/dev/null || exit 1
    ;;
esac

V_BIN="${FORGE_V_BIN:-$HOME/configs/bin/v}"
REVIEW_VM_MEM="${FORGE_REVIEW_VM_MEM:-2G}"
CI_FAST_COMMAND="${FORGE_CI_FAST_COMMAND:-bash scripts/ci/npm_ci_cached.sh && just ci-fast}"
CI_BROWSER_COMMAND="${FORGE_CI_BROWSER_COMMAND:-bash scripts/ci/npm_ci_cached.sh && just ci-browser}"
FORGE_BIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
JIGGY_CI_VM="${FORGE_JIGGY_CI_VM:-$FORGE_BIN_DIR/forge-ci-vm}"
WORKGRAPH_CI_VM="${FORGE_WORKGRAPH_CI_VM:-$FORGE_BIN_DIR/forge-workgraph-ci-vm}"

export FORGE_REPOSITORY FORGE_DIR FORGE_BARE_REPO="$BARE_REPO"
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

commit_state_file() {
  echo "$FORGE_DIR/state/commits/$1.state"
}

ci_log_file() {
  local branch="$1" sha="$2"
  if [ "$FORGE_REPOSITORY" = "workgraph" ]; then
    echo "$FORGE_DIR/logs/$sha.log"
  else
    echo "$FORGE_DIR/logs/$(sanitize "$branch")-${sha:0:12}.log"
  fi
}

deploy_log_file() {
  local sha="$1"
  if [ "$FORGE_REPOSITORY" = "workgraph" ]; then
    echo "$FORGE_DIR/logs/deploy-$sha.log"
  else
    echo "$FORGE_DIR/logs/deploy-latest.log"
  fi
}

_write_state_file() { # _write_state_file <file> <branch> <sha> <status> <log> [started]
  local file="$1" branch="$2" sha="$3" status="$4" log="$5" started="${6:-}"
  {
    echo "repository=$FORGE_REPOSITORY"
    echo "branch=$branch"
    echo "sha=$sha"
    echo "status=$status"
    echo "log=$log"
    [ -z "$started" ] || echo "started=$started"
    echo "updated=$(date +%s)"
  } >"$file.tmp"
  mv "$file.tmp" "$file"
}

# write_state <branch> <sha> <status> <log-path> [started-epoch]
write_state() {
  local branch="$1" sha="$2" status="$3" log="$4" started="${5:-}"
  _write_state_file "$(state_file "$branch")" "$branch" "$sha" "$status" "$log" "$started"
}

# Record every Workgraph result by full commit id. Publish branch state only
# while that commit is still its head, so a late stale job cannot hide newer CI.
# Prints the status actually recorded.
write_ci_state() {
  local branch="$1" sha="$2" status="$3" log="$4" started="${5:-}"
  local head actual_status="$status" commit_file
  exec 7>"$FORGE_DIR/state.lock"
  flock 7
  head="$(git -C "$BARE_REPO" rev-parse -q --verify "refs/heads/$branch" 2>/dev/null || true)"
  if [ "$head" != "$sha" ]; then
    actual_status="superseded"
  fi
  if [ "$FORGE_REPOSITORY" = "workgraph" ]; then
    mkdir -p "$FORGE_DIR/state/commits"
    commit_file="$(commit_state_file "$sha")"
    _write_state_file "$commit_file" "$branch" "$sha" "$actual_status" "$log" "$started"
  fi
  if [ "$head" = "$sha" ]; then
    write_state "$branch" "$sha" "$actual_status" "$log" "$started"
  fi
  printf '%s\n' "$actual_status"
}

read_state() {
  local file
  file="$(state_file "$1")"
  [ -f "$file" ] && cat "$file"
}
