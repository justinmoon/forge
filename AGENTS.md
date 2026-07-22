Read `~/configs/GLOBAL-AGENTS.md` before working here.

This is the standalone Jiggy forge coordinator. Keep it small: a bare Git
repository, hooks, merge/CI/review commands, and the review UI. Jiggy owns its
application checks and deployment script; `~/configs` owns the compute host.

Run `just check` before committing. Runtime dependencies come from the Nix
shell and `package-lock.json`.
