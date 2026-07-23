# Forge

A small personal forge for Jiggy, plus a narrow gate for Workgraph. It owns
canonical bare repositories, branch CI, and merge gates. Jiggy also has AI
reviews and the review UI. It runs on `compute`; Jiggy remains deployed on
`lab` through a Jiggy-owned callback.

The model is deliberately plain: a pushed branch is the proposal, Git hooks
wake the coordinator, and flat files under `~/forge` hold status and logs.
There are no PR objects or separate database.

## Commands

```sh
git push forge my-branch
bin/forge-status my-branch
bin/forge-merge my-branch
```

Direct pushes to master are rejected. `forge-merge` requires passing CI for
the current branch head and refuses untested merge results when master moved.

Workgraph uses its own bare repo and flat-file state:

```sh
./setup.sh workgraph
FORGE_REPOSITORY=workgraph bin/forge-status my-branch
FORGE_REPOSITORY=workgraph bin/forge-merge my-branch
```

Its branch gate boots a fresh QEMU agent-vm and runs only
`nix develop -c just pre-merge` at the pushed commit. A trusted result belongs
to the explicit gate ID and full commit SHA, so repeat pushes reuse the same
pass. Workgraph merges fast-forward `master` to that tested commit in an atomic
ref transaction. Branch state is advisory and never authorizes a merge.

Workgraph has no review UI or deploy callback. GitHub remains an output mirror,
not development ingress. Mirror failure does not undo or reject a canonical
merge. The compute systemd retry timer owns durable pending-mirror retries
through `FORGE_REPOSITORY=workgraph bin/forge-retry-mirror`; setup only repairs
the repository registration, remotes, and hooks.

## Runtime layout

- `~/git/jiggy.git`: Jiggy canonical bare repository
- `~/forge/state`: Jiggy branch and deploy state
- `~/forge/logs`: Jiggy CI, review, and deploy logs
- `~/git/workgraph.git`: Workgraph canonical bare repository
- `~/forge-workgraph/state/gates/<gate-id>/<sha>.state`: trusted Workgraph CI results
- `~/forge-workgraph/state`: advisory branch state
- `refs/forge/mirror-pending`: latest canonical commit awaiting a GitHub mirror
- `~/forge-workgraph/logs`: gate-and-commit CI and mirror logs
- `~/forge/reviews`, `~/forge/chats`: review artifacts
- `~/forge/vm-cache`: persistent CI lane disks

`setup.sh` creates or repairs the bare repository and installs hooks as
symlinks into this checkout. The compute NixOS config owns the systemd service,
runtime directories, and tailnet ingress.

## Development

```sh
nix develop
npm ci
just check
```
