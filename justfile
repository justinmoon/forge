set shell := ["bash", "-eu", "-o", "pipefail", "-c"]
set positional-arguments := true

default:
	@just --list --unsorted

start:
	@./run.sh

typecheck:
	@npx tsc --noEmit

lint:
	@npx biome check .

unit:
	@node --test tests/forge_review_test.mjs tests/forge_gate_test.mjs

shellcheck:
	@shellcheck --severity=error -x bin/forge-ci bin/forge-ci-vm bin/forge-workgraph-ci-vm bin/forge-codex-vm bin/forge-deploy bin/forge-detach bin/forge-lib.sh bin/forge-merge bin/forge-retry-mirror bin/forge-review bin/forge-status hooks/post-receive hooks/update run.sh setup.sh

browser:
	@if [ -n "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then npx playwright test; else nix develop --command npx playwright test; fi

check: typecheck lint shellcheck unit browser

setup:
	@./setup.sh
