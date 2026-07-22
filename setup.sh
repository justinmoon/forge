#!/usr/bin/env bash
# Idempotently create/repair the canonical bare repo and its hooks on compute.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
# shellcheck source=./bin/forge-lib.sh
source "$SCRIPT_DIR/bin/forge-lib.sh"

source_repo="${FORGE_SOURCE_REPO:-git@github.com:justinmoon/jiggy.git}"

echo "forge-setup: bare repo $BARE_REPO"
mkdir -p "$(dirname "$BARE_REPO")"
if [ ! -d "$BARE_REPO" ]; then
  git clone -q --bare "$source_repo" "$BARE_REPO"
  git -C "$BARE_REPO" remote remove origin
fi

git -C "$BARE_REPO" symbolic-ref HEAD refs/heads/master
git -C "$BARE_REPO" config receive.autoGC false
git -C "$BARE_REPO" config maintenance.auto false

if git -C "$BARE_REPO" remote get-url github >/dev/null 2>&1; then
  git -C "$BARE_REPO" remote set-url github git@github.com:justinmoon/jiggy.git
else
  git -C "$BARE_REPO" remote add github git@github.com:justinmoon/jiggy.git
fi

ln -sfn "$SCRIPT_DIR/hooks/update" "$BARE_REPO/hooks/update"
ln -sfn "$SCRIPT_DIR/hooks/post-receive" "$BARE_REPO/hooks/post-receive"

echo "forge-setup: done"
echo "forge-setup: mac remote: compute:git/jiggy.git"
