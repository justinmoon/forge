import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLEAN_ENV = { ...process.env };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR"]) {
  delete CLEAN_ENV[key];
}

function run(file, args = [], options = {}) {
  return execFileSync(file, args, { encoding: "utf8", env: CLEAN_ENV, ...options });
}

function attempt(file, args = [], options = {}) {
  return spawnSync(file, args, { encoding: "utf8", env: CLEAN_ENV, ...options });
}

function git(cwd, ...args) {
  return run("git", args, { cwd }).trim();
}

function fixture(repository = "workgraph") {
  const tmp = mkdtempSync(path.join(os.tmpdir(), `forge-${repository}-test-`));
  const bare = path.join(tmp, `${repository}.git`);
  const github = path.join(tmp, "github.git");
  const work = path.join(tmp, "work");
  run("git", ["init", "--bare", "--initial-branch=master", bare]);
  run("git", ["init", "--bare", "--initial-branch=master", github]);
  run("git", ["clone", bare, work]);
  git(work, "config", "user.name", "Test");
  git(work, "config", "user.email", "test@example.com");
  writeFileSync(path.join(work, "file.txt"), "base\n");
  git(work, "add", "file.txt");
  git(work, "commit", "-m", "base");
  git(work, "push", "origin", "master");
  const base = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-b", "feature");
  writeFileSync(path.join(work, "file.txt"), "base\nfeature\n");
  git(work, "commit", "-am", "feature");
  git(work, "push", "origin", "feature");
  const head = git(work, "rev-parse", "HEAD");
  git(bare, "config", "forge.repository", repository);
  git(bare, "remote", "add", "github", github);
  const forgeDir = path.join(tmp, repository === "workgraph" ? "forge-workgraph" : "forge");
  mkdirSync(path.join(forgeDir, "state"), { recursive: true });
  const env = {
    ...CLEAN_ENV,
    HOME: tmp,
    FORGE_REPOSITORY: repository,
    FORGE_BARE_REPO: bare,
    FORGE_DIR: forgeDir,
  };
  return { tmp, bare, github, work, base, head, forgeDir, env };
}

function writeState(f, sha, status = "pass") {
  const log = path.join(f.forgeDir, "logs", `${sha}.log`);
  mkdirSync(path.dirname(log), { recursive: true });
  writeFileSync(
    path.join(f.forgeDir, "state", "feature.state"),
    `repository=workgraph\nbranch=feature\nsha=${sha}\nstatus=${status}\nlog=${log}\nupdated=1\n`,
  );
}

function installUpdateHook(f) {
  mkdirSync(path.join(f.bare, "hooks"), { recursive: true });
  const hook = path.join(f.bare, "hooks", "update");
  rmSync(hook, { force: true });
  symlinkSync(path.join(ROOT, "hooks", "update"), hook);
}

test("update hook rejects direct master pushes and allows branches and gated updates", () => {
  const oldSha = "0".repeat(40);
  const newSha = "1".repeat(40);
  const direct = attempt(path.join(ROOT, "hooks", "update"), ["refs/heads/master", oldSha, newSha]);
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, /direct pushes to master are rejected/);
  assert.equal(attempt(path.join(ROOT, "hooks", "update"), ["refs/heads/feature", oldSha, newSha]).status, 0);
  assert.equal(
    attempt(path.join(ROOT, "hooks", "update"), ["refs/heads/master", oldSha, newSha], {
      env: { ...CLEAN_ENV, FORGE_MERGE: "1" },
    }).status,
    0,
  );
});

test("setup registers Workgraph separately and keeps Jiggy defaults", () => {
  for (const repository of ["workgraph", "jiggy"]) {
    const source = fixture(repository);
    try {
      const home = path.join(source.tmp, "setup-home");
      const mirror = path.join(source.tmp, "setup-mirror.git");
      mkdirSync(home, { recursive: true });
      run("git", ["init", "--bare", "--initial-branch=master", mirror]);
      const args = repository === "workgraph" ? ["workgraph"] : [];
      run(path.join(ROOT, "setup.sh"), args, {
        env: { ...CLEAN_ENV, HOME: home, FORGE_SOURCE_REPO: source.bare, FORGE_GITHUB_URL: mirror },
      });
      const bare = path.join(home, "git", `${repository}.git`);
      assert.equal(git(bare, "config", "forge.repository"), repository);
      assert.equal(git(bare, "remote", "get-url", "github"), mirror);
      assert.equal(readlinkSync(path.join(bare, "hooks", "update")), path.join(ROOT, "hooks", "update"));
      assert.equal(readlinkSync(path.join(bare, "hooks", "post-receive")), path.join(ROOT, "hooks", "post-receive"));
    } finally {
      rmSync(source.tmp, { recursive: true, force: true });
    }
  }
});

test("Workgraph CI selects its one command and writes full-commit durable state and logs", () => {
  const f = fixture();
  try {
    const calls = path.join(f.tmp, "calls");
    const stub = path.join(f.tmp, "workgraph-ci-stub");
    writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>${JSON.stringify(calls)}\nexit "\${STUB_RC:-0}"\n`);
    chmodSync(stub, 0o755);
    const env = { ...f.env, FORGE_WORKGRAPH_CI_VM: stub };
    run(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head], { env });
    assert.equal(readFileSync(calls, "utf8").trim(), f.head);
    const branchState = readFileSync(path.join(f.forgeDir, "state", "feature.state"), "utf8");
    const commitState = readFileSync(path.join(f.forgeDir, "state", "commits", `${f.head}.state`), "utf8");
    assert.match(branchState, new RegExp(`sha=${f.head}`));
    assert.match(branchState, /status=pass/);
    assert.match(commitState, new RegExp(`sha=${f.head}`));
    assert.match(commitState, /status=pass/);
    const log = path.join(f.forgeDir, "logs", `${f.head}.log`);
    assert.match(readFileSync(log, "utf8"), new RegExp(`sha=${f.head}`));

    run(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head], { env: { ...env, STUB_RC: "1" } });
    assert.match(readFileSync(path.join(f.forgeDir, "state", "feature.state"), "utf8"), /status=fail/);

    writeFileSync(path.join(f.work, "file.txt"), "base\nfeature\nnew head\n");
    git(f.work, "commit", "-am", "new head");
    git(f.work, "push", "origin", "feature");
    const newHead = git(f.work, "rev-parse", "HEAD");
    run(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head], { env });
    assert.match(
      readFileSync(path.join(f.forgeDir, "state", "commits", `${f.head}.state`), "utf8"),
      /status=superseded/,
    );
    assert.doesNotMatch(
      readFileSync(path.join(f.forgeDir, "state", "feature.state"), "utf8"),
      new RegExp(`sha=${newHead}`),
    );
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Workgraph VM runner uses a fresh disk and the exact pre-merge command", () => {
  const f = fixture();
  try {
    const calls = path.join(f.tmp, "v-calls");
    const stub = path.join(f.tmp, "v-stub");
    writeFileSync(
      stub,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >>${JSON.stringify(calls)}
case "$1" in
  up) echo fresh-workgraph-vm ;;
  exec)
    if [[ "$*" == *'.forge-ci/run.sh'* ]]; then
      grep '^nix develop -c just pre-merge$' .forge-ci/run.sh >>${JSON.stringify(calls)}
    fi
    ;;
  down) ;;
esac
`,
    );
    chmodSync(stub, 0o755);
    run(path.join(ROOT, "bin", "forge-workgraph-ci-vm"), [f.head], {
      env: { ...f.env, FORGE_V_BIN: stub },
    });
    const text = readFileSync(calls, "utf8");
    assert.match(text, /up workgraph-ci --local --no-ssh --no-tmux-window/);
    assert.doesNotMatch(text, /cache-image/);
    assert.match(text, /^nix develop -c just pre-merge$/m);
    assert.match(text, /down fresh-workgraph-vm -f/);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Workgraph merge rejects failing, stale, and untested ancestry", () => {
  const failing = fixture();
  const stale = fixture();
  const ancestry = fixture();
  try {
    writeState(failing, failing.head, "fail");
    let result = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: failing.env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not 'pass'/);
    result = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature", "--force"], { env: failing.env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /does not allow bypassing/);

    writeState(stale, stale.head);
    writeFileSync(path.join(stale.work, "file.txt"), "base\nfeature\nstale\n");
    git(stale.work, "commit", "-am", "move feature");
    git(stale.work, "push", "origin", "feature");
    result = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: stale.env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /branch head is .*wait for CI/);

    writeState(ancestry, ancestry.head);
    git(ancestry.work, "checkout", "master");
    git(ancestry.work, "checkout", "-b", "master-advance");
    writeFileSync(path.join(ancestry.work, "master.txt"), "advance\n");
    git(ancestry.work, "add", "master.txt");
    git(ancestry.work, "commit", "-m", "advance master");
    const advanced = git(ancestry.work, "rev-parse", "HEAD");
    git(ancestry.work, "push", "origin", "master-advance");
    git(ancestry.bare, "update-ref", "refs/heads/master", advanced);
    result = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: ancestry.env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /master has advanced past feature/);
  } finally {
    for (const f of [failing, stale, ancestry]) rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("passing Workgraph merge lands only tested ancestry and mirrors master", () => {
  const f = fixture();
  try {
    installUpdateHook(f);
    writeState(f, f.head);
    const output = run(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
    const master = git(f.bare, "rev-parse", "master");
    assert.equal(git(f.github, "rev-parse", "master"), master);
    assert.equal(git(f.bare, "rev-parse", "master^2"), f.head);
    assert.match(output, /mirrored/);
    const deployState = readFileSync(path.join(f.forgeDir, "state", "deploy.state"), "utf8");
    assert.match(deployState, new RegExp(`sha=${master}`));
    assert.match(deployState, /status=pass/);
    const deployLog = path.join(f.forgeDir, "logs", `deploy-${master}.log`);
    assert.match(readFileSync(deployLog, "utf8"), /mirrored master to github/);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Jiggy keeps its two existing CI lanes and state layout", () => {
  const f = fixture("jiggy");
  try {
    const calls = path.join(f.tmp, "jiggy-calls");
    const stub = path.join(f.tmp, "jiggy-ci-stub");
    writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >${JSON.stringify(calls)}\n`);
    chmodSync(stub, 0o755);
    run(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head], {
      env: { ...f.env, FORGE_JIGGY_CI_VM: stub },
    });
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [
      f.head,
      "bash scripts/ci/npm_ci_cached.sh && just ci-fast",
      "bash scripts/ci/npm_ci_cached.sh && just ci-browser",
    ]);
    const state = readFileSync(path.join(f.forgeDir, "state", "feature.state"), "utf8");
    assert.match(state, /status=pass/);
    assert.match(state, new RegExp(`logs/feature-${f.head.slice(0, 12)}.log`));
    assert.equal(existsSync(path.join(f.forgeDir, "state", "commits")), false);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});
