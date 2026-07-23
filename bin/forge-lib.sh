# shellcheck shell=bash
# Shared setup for forge scripts. Sourced, not executed.
# Scripts run on compute, often from git-hook or ssh contexts with a minimal
# environment, so pin PATH to the user profile and system profile first.
# /run/wrappers/bin first: that's where NixOS keeps setuid binaries (sudo).
export PATH="/run/wrappers/bin:/etc/profiles/per-user/$USER/bin:/run/current-system/sw/bin:$PATH"

# In hooks, the bare repo registration and paths are authoritative. Direct
# commands may select a repository through their environment.
hook_context=0
hook_repository=""
hook_forge_dir=""
hook_bare_repo=""
if [ -n "${GIT_DIR:-}" ] && [ "$(git rev-parse --is-bare-repository 2>/dev/null || true)" = "true" ]; then
  hook_context=1
  hook_repository="$(git config --local --get forge.repository 2>/dev/null || true)"
  hook_forge_dir="$(git config --local --get forge.stateDir 2>/dev/null || true)"
  hook_bare_repo="$(git rev-parse --absolute-git-dir)"
fi
if [ "$hook_context" -eq 1 ] && [ -n "$hook_repository" ]; then
  repository_registration="$hook_repository"
else
  repository_registration="${FORGE_REPOSITORY:-jiggy}"
fi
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
    if [ "$hook_context" -eq 1 ]; then
      FORGE_DIR="${hook_forge_dir:-$HOME/forge}"
      BARE_REPO="$hook_bare_repo"
    else
      FORGE_DIR="${FORGE_DIR:-$HOME/forge}"
      BARE_REPO="${FORGE_BARE_REPO:-$HOME/git/jiggy.git}"
    fi
    CI_KIND="jiggy"
    ENABLE_REVIEW=1
    MIRROR_REQUIRED=0
    DEPLOY_HOST="${FORGE_DEPLOY_HOST:-}"
    DEPLOY_PATH="${FORGE_DEPLOY_PATH:-}"
    ;;
  workgraph)
    if [ "$hook_context" -eq 1 ]; then
      FORGE_DIR="${hook_forge_dir:-$HOME/forge-workgraph}"
      BARE_REPO="$hook_bare_repo"
    else
      FORGE_DIR="${FORGE_WORKGRAPH_DIR:-${caller_forge_dir:-$HOME/forge-workgraph}}"
      BARE_REPO="${FORGE_WORKGRAPH_BARE_REPO:-${caller_bare_repo:-$HOME/git/workgraph.git}}"
    fi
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
SSH_BIN="${FORGE_SSH_BIN:-ssh}"
V_BOOT_LOCK="$HOME/forge-vm-boot.lock"
REVIEW_VM_MEM="${FORGE_REVIEW_VM_MEM:-2G}"
CI_FAST_COMMAND="${FORGE_CI_FAST_COMMAND:-bash scripts/ci/npm_ci_cached.sh && just ci-fast}"
CI_BROWSER_COMMAND="${FORGE_CI_BROWSER_COMMAND:-bash scripts/ci/npm_ci_cached.sh && just ci-browser}"
FORGE_BIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
JIGGY_CI_VM="${FORGE_JIGGY_CI_VM:-$FORGE_BIN_DIR/forge-ci-vm}"
WORKGRAPH_CI_VM="${FORGE_WORKGRAPH_CI_VM:-$FORGE_BIN_DIR/forge-workgraph-ci-vm}"
# Bump only when the Workgraph gate policy or command changes.
WORKGRAPH_GATE_ID="workgraph-pre-merge-v1"

export FORGE_REPOSITORY FORGE_DIR FORGE_BARE_REPO="$BARE_REPO"
mkdir -p "$FORGE_DIR/state" "$FORGE_DIR/logs" "$FORGE_DIR/ci"

# Guest readiness probe: /vm-cache is mounted/chowned by a first-boot
# oneshot after sshd is already up; writable means fully booted.
# shellcheck disable=SC2016
GUEST_READY='for _ in $(seq 1 120); do [ -w /vm-cache/tmp ] && break; sleep 1; done; [ -w /vm-cache/tmp ]'

sanitize() {
  printf '%s' "$1" | sed 's/[^A-Za-z0-9_.-]/-/g'
}

# Branch state is advisory only; collisions cannot authorize a merge.
branch_key() {
  sanitize "$1"
}

state_file() {
  echo "$FORGE_DIR/state/$(branch_key "$1").state"
}

gate_state_file() {
  echo "$FORGE_DIR/state/gates/$WORKGRAPH_GATE_ID/$1.state"
}

ci_log_file() {
  local branch="$1" sha="$2"
  if [ "$FORGE_REPOSITORY" = "workgraph" ]; then
    echo "$FORGE_DIR/logs/$WORKGRAPH_GATE_ID-$sha.log"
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

MIRROR_PENDING_REF="refs/forge/mirror-pending"

_write_state_file() { # _write_state_file <file> <branch> <sha> <status> <log> [started] [run-id]
  local file="$1" branch="$2" sha="$3" status="$4" log="$5" started="${6:-}" run_id="${7:-}"
  {
    echo "repository=$FORGE_REPOSITORY"
    echo "branch=$branch"
    echo "sha=$sha"
    echo "status=$status"
    echo "log=$log"
    [ -z "$started" ] || echo "started=$started"
    [ -z "$run_id" ] || echo "run_id=$run_id"
    echo "updated=$(date +%s)"
  } >"$file.tmp"
  mv "$file.tmp" "$file"
}

# write_state <branch> <sha> <status> <log-path> [started-epoch]
write_state() {
  local branch="$1" sha="$2" status="$3" log="$4" started="${5:-}"
  _write_state_file "$(state_file "$branch")" "$branch" "$sha" "$status" "$log" "$started"
}

# Advisory branch state never authorizes a Workgraph merge. Publish it only
# while the branch still names this commit, so late jobs do not confuse status.
write_current_branch_state() (
  local branch="$1" sha="$2" status="$3" log="$4" started="${5:-}" head
  exec 7>"$FORGE_DIR/state.lock"
  flock 7
  head="$(git -C "$BARE_REPO" rev-parse -q --verify "refs/heads/$branch" 2>/dev/null || true)"
  [ "$head" != "$sha" ] || _write_state_file "$(state_file "$branch")" "$branch" "$sha" "$status" "$log" "$started"
)

# Jiggy keeps its push-generation state model. These locks live in subshells
# so a CI process never holds the global state lock while its VM runs.
queue_ci_state() (
  local branch="$1" sha="$2" log="$3" run_id head status="queued"
  [ "$FORGE_REPOSITORY" = "jiggy" ] || return 2
  run_id="$(date +%s%N)-$$-$RANDOM"
  exec 7>"$FORGE_DIR/state.lock"
  flock 7
  head="$(git -C "$BARE_REPO" rev-parse -q --verify "refs/heads/$branch" 2>/dev/null || true)"
  [ "$head" = "$sha" ] || status="superseded"
  if [ "$status" = "queued" ]; then
    _write_state_file "$(state_file "$branch")" "$branch" "$sha" "$status" "$log" "" "$run_id"
  fi
  printf '%s\n' "$run_id"
)

write_ci_state() (
  local branch="$1" sha="$2" status="$3" log="$4" started="${5:-}" run_id="${6:-}"
  local head state state_sha state_run actual_status="$status"
  [ "$FORGE_REPOSITORY" = "jiggy" ] || return 2
  exec 7>"$FORGE_DIR/state.lock"
  flock 7
  head="$(git -C "$BARE_REPO" rev-parse -q --verify "refs/heads/$branch" 2>/dev/null || true)"
  state="$(read_state "$branch" || true)"
  state_sha="$(printf '%s\n' "$state" | sed -n 's/^sha=//p')"
  state_run="$(printf '%s\n' "$state" | sed -n 's/^run_id=//p')"
  if [ "$head" != "$sha" ] || [ -z "$run_id" ] || [ "$state_sha" != "$sha" ] || [ "$state_run" != "$run_id" ]; then
    actual_status="superseded"
  fi
  if [ "$actual_status" != "superseded" ]; then
    _write_state_file "$(state_file "$branch")" "$branch" "$sha" "$actual_status" "$log" "$started" "$run_id"
  fi
  printf '%s\n' "$actual_status"
)

write_gate_state() { # write_gate_state <sha> <status> <log> [started]
  local sha="$1" status="$2" log="$3" started="${4:-}" file
  mkdir -p "$FORGE_DIR/state/gates/$WORKGRAPH_GATE_ID"
  file="$(gate_state_file "$sha")"
  {
    echo "repository=workgraph"
    echo "gate_id=$WORKGRAPH_GATE_ID"
    echo "sha=$sha"
    echo "status=$status"
    echo "log=$log"
    [ -z "$started" ] || echo "started=$started"
    echo "updated=$(date +%s)"
  } >"$file.tmp"
  mv "$file.tmp" "$file"
}

trusted_gate_status() { # trusted_gate_status <sha>; prints a validated status
  local sha="$1" state repository gate state_sha status
  state="$(cat "$(gate_state_file "$sha")" 2>/dev/null || true)"
  repository="$(printf '%s\n' "$state" | sed -n 's/^repository=//p')"
  gate="$(printf '%s\n' "$state" | sed -n 's/^gate_id=//p')"
  state_sha="$(printf '%s\n' "$state" | sed -n 's/^sha=//p')"
  status="$(printf '%s\n' "$state" | sed -n 's/^status=//p')"
  if [ "$repository" = "workgraph" ] && [ "$gate" = "$WORKGRAPH_GATE_ID" ] && [ "$state_sha" = "$sha" ]; then
    printf '%s\n' "$status"
  fi
}

pending_mirror_sha() {
  git -C "$BARE_REPO" rev-parse -q --verify "$MIRROR_PENDING_REF" 2>/dev/null || true
}

# Expected-old deletion: a newer canonical merge may replace the pending ref
# while an older mirror runs. In that case, leave the newer target pending.
clear_mirror_pending() { # clear_mirror_pending <sha>
  local sha="$1"
  git -C "$BARE_REPO" update-ref -d "$MIRROR_PENDING_REF" "$sha" 2>/dev/null || true
}

read_state() {
  local file
  file="$(state_file "$1")"
  [ -f "$file" ] && cat "$file"
}
