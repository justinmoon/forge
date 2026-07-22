# Forge

A small personal forge for Jiggy. It owns the canonical bare repository,
branch CI, the merge gate, AI reviews, and the review UI. It runs on `compute`;
Jiggy remains deployed on `lab` through a Jiggy-owned callback.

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

## Runtime layout

- `~/git/jiggy.git`: canonical bare repository
- `~/forge/state`: branch and deploy state
- `~/forge/logs`: CI, review, and deploy logs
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
