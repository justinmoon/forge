#!/usr/bin/env bash
# Run the review UI on loopback. The compute host publishes it to the tailnet.
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
port=${PORT:-3012}

# The systemd unit provides a minimal PATH; the review chat shells out to
# codex, which lives in the per-user profile. Same pinning as forge-lib.sh.
user_name="$(id -un)"
export PATH="/etc/profiles/per-user/$user_name/bin:/run/current-system/sw/bin:$PATH"

cd "$repo_root"
exec env NODE_ENV=production PORT="$port" node server/index.ts
