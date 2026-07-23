#!/usr/bin/env bash
# Idempotently create/repair the canonical bare repo and its hooks on compute.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
export FORGE_REPOSITORY="${1:-${FORGE_REPOSITORY:-jiggy}}"
# shellcheck source=./bin/forge-lib.sh
source "$SCRIPT_DIR/bin/forge-lib.sh"

case "$FORGE_REPOSITORY" in
  jiggy)
    default_remote="git@github.com:justinmoon/jiggy.git"
    ;;
  workgraph)
    default_remote="git@github.com:justinmoon/workgraph.git"
    ;;
esac
source_repo="${FORGE_SOURCE_REPO:-$default_remote}"
github_url="${FORGE_GITHUB_URL:-$default_remote}"

echo "forge-setup: bare repo $BARE_REPO"
mkdir -p "$(dirname "$BARE_REPO")"
if [ ! -d "$BARE_REPO" ]; then
  git clone -q --bare "$source_repo" "$BARE_REPO"
  git -C "$BARE_REPO" remote remove origin
fi

git -C "$BARE_REPO" symbolic-ref HEAD refs/heads/master
git -C "$BARE_REPO" config receive.autoGC false
git -C "$BARE_REPO" config maintenance.auto false
git -C "$BARE_REPO" config forge.repository "$FORGE_REPOSITORY"
git -C "$BARE_REPO" config forge.stateDir "$FORGE_DIR"

if git -C "$BARE_REPO" remote get-url github >/dev/null 2>&1; then
  git -C "$BARE_REPO" remote set-url github "$github_url"
else
  git -C "$BARE_REPO" remote add github "$github_url"
fi

ln -sfn "$SCRIPT_DIR/hooks/update" "$BARE_REPO/hooks/update"
ln -sfn "$SCRIPT_DIR/hooks/post-receive" "$BARE_REPO/hooks/post-receive"

if [ "$FORGE_REPOSITORY" = "workgraph" ]; then
  "$SCRIPT_DIR/bin/forge-retry-mirror"
fi

echo "forge-setup: done ($FORGE_REPOSITORY)"
echo "forge-setup: mac remote: compute:git/$FORGE_REPOSITORY.git"
