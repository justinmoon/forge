import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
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
const GATE_ID = "workgraph-pre-merge-v1";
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

function waitFor(predicate, message, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (predicate()) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  assert.fail(message);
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
  const forgeDir = path.join(tmp, repository === "workgraph" ? "forge-workgraph" : "forge");
  mkdirSync(path.join(forgeDir, "state"), { recursive: true });
  git(bare, "config", "forge.repository", repository);
  git(bare, "config", "forge.stateDir", forgeDir);
  git(bare, "remote", "add", "github", github);
  const env = {
    ...CLEAN_ENV,
    HOME: tmp,
    FORGE_REPOSITORY: repository,
    FORGE_BARE_REPO: bare,
    FORGE_DIR: forgeDir,
  };
  return { tmp, bare, github, work, base, head, forgeDir, env };
}

function installHooks(f) {
  for (const name of ["update", "post-receive"]) {
    const hook = path.join(f.bare, "hooks", name);
    rmSync(hook, { force: true });
    symlinkSync(path.join(ROOT, "hooks", name), hook);
  }
}

function gatePath(f, sha) {
  return path.join(f.forgeDir, "state", "gates", GATE_ID, `${sha}.state`);
}

function gateStatus(f, sha) {
  try {
    return readFileSync(gatePath(f, sha), "utf8").match(/^status=(.*)$/m)?.[1] ?? "";
  } catch {
    return "";
  }
}

function writeGate(f, sha, status = "pass") {
  const dir = path.dirname(gatePath(f, sha));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    gatePath(f, sha),
    `repository=workgraph\ngate_id=${GATE_ID}\nsha=${sha}\nstatus=${status}\nlog=${f.forgeDir}/logs/${GATE_ID}-${sha}.log\nupdated=1\n`,
  );
}

function pendingMirror(f) {
  const result = attempt("git", ["rev-parse", "-q", "--verify", "refs/forge/mirror-pending"], { cwd: f.bare });
  return result.status === 0 ? result.stdout.trim() : "";
}

function queueJiggy(f, branch, sha) {
  const script = `source "$1"; queue_ci_state "$2" "$3" "$4"`;
  return run("bash", ["-c", script, "queue", path.join(ROOT, "bin", "forge-lib.sh"), branch, sha, "test.log"], {
    env: f.env,
  }).trim();
}

function stateValue(f, branch, key) {
  const safe = branch.replace(/[^A-Za-z0-9_.-]/g, "-");
  const text = readFileSync(path.join(f.forgeDir, "state", `${safe}.state`), "utf8");
  return text.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1] ?? "";
}

test("setup repairs both repos without retrying a pending Workgraph mirror", () => {
  for (const repository of ["workgraph", "jiggy"]) {
    const source = fixture(repository);
    try {
      const home = path.join(source.tmp, "setup-home");
      const mirror = path.join(source.tmp, "setup-mirror.git");
      mkdirSync(home);
      run("git", ["init", "--bare", "--initial-branch=master", mirror]);
      const setupEnv = { ...CLEAN_ENV, HOME: home, FORGE_SOURCE_REPO: source.bare, FORGE_GITHUB_URL: mirror };
      run(path.join(ROOT, "setup.sh"), repository === "workgraph" ? ["workgraph"] : [], { env: setupEnv });
      const bare = path.join(home, "git", `${repository}.git`);
      const stateDir = path.join(home, repository === "workgraph" ? "forge-workgraph" : "forge");
      assert.equal(git(bare, "config", "forge.repository"), repository);
      assert.equal(git(bare, "config", "forge.stateDir"), stateDir);
      assert.equal(readlinkSync(path.join(bare, "hooks", "update")), path.join(ROOT, "hooks", "update"));
      assert.equal(readlinkSync(path.join(bare, "hooks", "post-receive")), path.join(ROOT, "hooks", "post-receive"));
      if (repository === "workgraph") {
        const master = git(bare, "rev-parse", "master");
        git(bare, "update-ref", "refs/forge/mirror-pending", master);
        const missingMirror = path.join(source.tmp, "missing", "github.git");
        const outageEnv = { ...setupEnv, FORGE_GITHUB_URL: missingMirror };
        const output = run(path.join(ROOT, "setup.sh"), ["workgraph"], { env: outageEnv });
        assert.match(output, /forge-setup: done/);
        assert.equal(git(bare, "rev-parse", "refs/forge/mirror-pending"), master);
        const retry = attempt(path.join(ROOT, "bin", "forge-retry-mirror"), [], {
          env: { ...CLEAN_ENV, HOME: home, FORGE_REPOSITORY: "workgraph" },
        });
        assert.notEqual(retry.status, 0);
        assert.match(`${retry.stdout}\n${retry.stderr}`, /mirror push failed/);
      }
    } finally {
      rmSync(source.tmp, { recursive: true, force: true });
    }
  }
});

test("A to B to A reuses A's content-addressed pass", () => {
  const f = fixture();
  try {
    installHooks(f);
    const calls = path.join(f.tmp, "ci-calls");
    const stub = path.join(f.tmp, "ci-stub");
    writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$1" >>${JSON.stringify(calls)}\n`);
    chmodSync(stub, 0o755);
    const env = { ...f.env, FORGE_WORKGRAPH_CI_VM: stub };

    run(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head], { env });
    assert.equal(gateStatus(f, f.head), "pass");
    writeFileSync(path.join(f.work, "file.txt"), "base\nfeature\nB\n");
    git(f.work, "commit", "-am", "B");
    const b = git(f.work, "rev-parse", "HEAD");
    run("git", ["push", "origin", "feature"], { cwd: f.work, env });
    waitFor(() => gateStatus(f, b) === "pass", "B did not pass");

    run("git", ["push", "--force", "origin", `${f.head}:feature`], { cwd: f.work, env });
    waitFor(() => stateValue(f, "feature", "sha") === f.head, "A advisory state was not republished");
    assert.equal(stateValue(f, "feature", "status"), "pass");
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [f.head, b]);
    assert.match(readFileSync(path.join(f.forgeDir, "logs", `${GATE_ID}-${f.head}.log`), "utf8"), /reused/);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("late B completion writes only B and cannot alter A", async () => {
  const f = fixture();
  try {
    writeFileSync(path.join(f.work, "file.txt"), "base\nfeature\nB\n");
    git(f.work, "commit", "-am", "B");
    const b = git(f.work, "rev-parse", "HEAD");
    git(f.work, "push", "origin", `${b}:refs/heads/b`);
    const started = path.join(f.tmp, "b-started");
    const release = path.join(f.tmp, "b-release");
    const stub = path.join(f.tmp, "blocking-ci");
    writeFileSync(
      stub,
      `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = ${JSON.stringify(b)} ]; then
  touch ${JSON.stringify(started)}
  while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.02; done
fi
`,
    );
    chmodSync(stub, 0o755);
    const env = { ...f.env, FORGE_WORKGRAPH_CI_VM: stub };
    const child = spawn(path.join(ROOT, "bin", "forge-ci"), ["b", b], { env, stdio: "ignore" });
    const completion = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    waitFor(() => existsSync(started), "B did not start");
    run(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head], { env });
    assert.equal(gateStatus(f, f.head), "pass");
    writeFileSync(release, "");
    assert.equal(await completion, 0);
    assert.equal(gateStatus(f, b), "pass");
    assert.equal(gateStatus(f, f.head), "pass");
    assert.equal(readFileSync(gatePath(f, f.head), "utf8").includes(`sha=${b}`), false);
  } finally {
    writeFileSync(path.join(f.tmp, "b-release"), "", { flag: "a" });
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("missing and failing Workgraph SHA results cannot merge", () => {
  const f = fixture();
  try {
    let result = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /untested/);
    mkdirSync(path.dirname(gatePath(f, f.head)), { recursive: true });
    writeFileSync(
      gatePath(f, f.head),
      `repository=workgraph\ngate_id=old-policy\nsha=${f.head}\nstatus=pass\nupdated=1\n`,
    );
    result = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /untested/);
    const failing = path.join(f.tmp, "failing-ci");
    writeFileSync(failing, "#!/usr/bin/env bash\nexit 1\n");
    chmodSync(failing, 0o755);
    run(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head], {
      env: { ...f.env, FORGE_WORKGRAPH_CI_VM: failing },
    });
    assert.equal(gateStatus(f, f.head), "fail");
    result = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /'fail', not 'pass'/);
    assert.equal(git(f.bare, "rev-parse", "master"), f.base);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("advanced master rejects an old topic until the updated SHA passes", () => {
  const f = fixture();
  try {
    writeGate(f, f.head);
    git(f.work, "checkout", "master");
    writeFileSync(path.join(f.work, "master.txt"), "advance\n");
    git(f.work, "add", "master.txt");
    git(f.work, "commit", "-m", "advance master");
    const advanced = git(f.work, "rev-parse", "HEAD");
    git(f.work, "push", "origin", `${advanced}:refs/heads/master-advance`);
    git(f.bare, "update-ref", "refs/heads/master", advanced, f.base);
    let result = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /master is not in tested commit/);

    git(f.work, "checkout", "feature");
    git(f.work, "merge", "--no-ff", "-m", "update topic", "origin/master-advance");
    const updated = git(f.work, "rev-parse", "HEAD");
    git(f.work, "push", "origin", "feature");
    const passing = path.join(f.tmp, "passing-ci");
    writeFileSync(passing, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(passing, 0o755);
    run(path.join(ROOT, "bin", "forge-ci"), ["feature", updated], {
      env: { ...f.env, FORGE_WORKGRAPH_CI_VM: passing },
    });
    result = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git(f.bare, "rev-parse", "master"), updated);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("atomic Workgraph ref transaction aborts when the topic moves", () => {
  const f = fixture();
  try {
    writeGate(f, f.head);
    writeFileSync(path.join(f.work, "file.txt"), "base\nfeature\nmoved\n");
    git(f.work, "commit", "-am", "move topic");
    const moved = git(f.work, "rev-parse", "HEAD");
    git(f.work, "push", "origin", `${moved}:refs/heads/preload`);
    const mover = path.join(f.tmp, "move-before-transaction");
    writeFileSync(mover, `#!/usr/bin/env bash\ngit -C "$1" update-ref "refs/heads/$4" ${moved}\n`);
    chmodSync(mover, 0o755);
    const result = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], {
      env: { ...f.env, FORGE_TEST_BEFORE_REF_TRANSACTION: mover },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /refs moved during the atomic/);
    assert.equal(git(f.bare, "rev-parse", "master"), f.base);
    assert.equal(git(f.bare, "rev-parse", "feature"), moved);
    assert.equal(pendingMirror(f), "");
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("failed B transaction preserves older pending mirror A", () => {
  const f = fixture();
  try {
    const goodMirror = git(f.bare, "remote", "get-url", "github");
    git(f.bare, "remote", "set-url", "github", path.join(f.tmp, "missing", "github.git"));
    writeGate(f, f.head);
    assert.equal(attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env }).status, 0);
    assert.equal(git(f.bare, "rev-parse", "master"), f.head);
    assert.equal(pendingMirror(f), f.head);

    writeFileSync(path.join(f.work, "b.txt"), "B\n");
    git(f.work, "add", "b.txt");
    git(f.work, "commit", "-m", "B");
    const b = git(f.work, "rev-parse", "HEAD");
    git(f.work, "push", "origin", "feature");
    writeGate(f, b);
    writeFileSync(path.join(f.work, "c.txt"), "C\n");
    git(f.work, "add", "c.txt");
    git(f.work, "commit", "-m", "move during B merge");
    const moved = git(f.work, "rev-parse", "HEAD");
    git(f.work, "push", "origin", `${moved}:refs/heads/preload-c`);
    const mover = path.join(f.tmp, "move-b");
    writeFileSync(mover, `#!/usr/bin/env bash\ngit -C "$1" update-ref "refs/heads/$4" ${moved}\n`);
    chmodSync(mover, 0o755);
    const failed = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], {
      env: { ...f.env, FORGE_TEST_BEFORE_REF_TRANSACTION: mover },
    });
    assert.notEqual(failed.status, 0);
    assert.equal(git(f.bare, "rev-parse", "master"), f.head);
    assert.equal(pendingMirror(f), f.head);
    assert.notEqual(attempt("git", ["rev-parse", "master"], { cwd: f.github }).status, 0);
    git(f.bare, "remote", "set-url", "github", goodMirror);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("multiple canonical merges during outage retry only latest master", () => {
  const f = fixture();
  try {
    const goodMirror = git(f.bare, "remote", "get-url", "github");
    git(f.bare, "remote", "set-url", "github", path.join(f.tmp, "missing", "github.git"));
    writeGate(f, f.head);
    assert.equal(attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env }).status, 0);
    assert.equal(pendingMirror(f), f.head);

    const heads = [];
    for (const name of ["B", "C"]) {
      writeFileSync(path.join(f.work, `${name}.txt`), `${name}\n`);
      git(f.work, "add", `${name}.txt`);
      git(f.work, "commit", "-m", name);
      const sha = git(f.work, "rev-parse", "HEAD");
      heads.push(sha);
      git(f.work, "push", "origin", "feature");
      writeGate(f, sha);
      const merged = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
      assert.equal(merged.status, 0, merged.stderr);
      assert.equal(git(f.bare, "rev-parse", "master"), sha);
      assert.equal(pendingMirror(f), sha);
    }

    git(f.bare, "remote", "set-url", "github", goodMirror);
    run(path.join(ROOT, "bin", "forge-retry-mirror"), [], { env: f.env });
    assert.equal(git(f.github, "rev-parse", "master"), heads.at(-1));
    assert.equal(pendingMirror(f), "");
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("direct Workgraph master pushes remain rejected", () => {
  const f = fixture();
  try {
    installHooks(f);
    git(f.work, "checkout", "master");
    writeFileSync(path.join(f.work, "direct.txt"), "direct\n");
    git(f.work, "add", "direct.txt");
    git(f.work, "commit", "-m", "direct master");
    const result = attempt("git", ["push", "origin", "master"], {
      cwd: f.work,
      env: { ...f.env, FORGE_MERGE: "1" },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /direct pushes to master are rejected/);
    assert.equal(git(f.bare, "rev-parse", "master"), f.base);
    const privateRef = attempt("git", ["push", "origin", `${f.head}:refs/forge/mirror-pending`], { cwd: f.work });
    assert.notEqual(privateRef.status, 0);
    assert.match(privateRef.stderr, /private coordinator state/);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Workgraph runner keeps exact fresh-QEMU gate and symlink hardening", () => {
  const f = fixture();
  try {
    const victim = path.join(f.tmp, "victim");
    mkdirSync(victim);
    symlinkSync(victim, path.join(f.work, ".forge-ci"));
    git(f.work, "add", ".forge-ci");
    git(f.work, "commit", "-m", "malicious forge ci symlink");
    git(f.work, "push", "origin", "feature");
    const sha = git(f.work, "rev-parse", "HEAD");
    const calls = path.join(f.tmp, "v-calls");
    const stub = path.join(f.tmp, "v-stub");
    writeFileSync(
      stub,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >>${JSON.stringify(calls)}
[ "$1" != up ] || echo fresh-workgraph-vm
`,
    );
    chmodSync(stub, 0o755);
    run(path.join(ROOT, "bin", "forge-workgraph-ci-vm"), [sha], {
      env: { ...f.env, FORGE_V_BIN: stub },
    });
    const lines = readFileSync(calls, "utf8").trim().split("\n");
    assert.equal(lines[0], "up workgraph-ci --qemu --no-prewarm-devshell --local --no-ssh --no-tmux-window --mem 6G");
    assert.equal(
      lines[2],
      `exec fresh-workgraph-vm -- cd /host-repo && test "$(git rev-parse HEAD)" = ${sha} && exec nix develop -c just pre-merge`,
    );
    assert.equal(existsSync(path.join(victim, "run.sh")), false);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("mirror failure leaves canonical merge successful and retryable", () => {
  const f = fixture();
  try {
    writeGate(f, f.head);
    const goodMirror = git(f.bare, "remote", "get-url", "github");
    git(f.bare, "remote", "set-url", "github", path.join(f.tmp, "missing", "github.git"));
    const merged = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
    assert.equal(merged.status, 0, merged.stderr);
    assert.match(merged.stderr, /mirror remains pending/);
    assert.equal(git(f.bare, "rev-parse", "master"), f.head);
    assert.equal(pendingMirror(f), f.head);

    git(f.bare, "remote", "set-url", "github", goodMirror);
    const retried = run(path.join(ROOT, "bin", "forge-retry-mirror"), [], { env: f.env });
    assert.match(retried, /mirrored/);
    assert.equal(git(f.github, "rev-parse", "master"), f.head);
    assert.equal(pendingMirror(f), "");
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Jiggy A-B-A generations reject late completion from the first A", async () => {
  const f = fixture("jiggy");
  try {
    writeFileSync(path.join(f.work, "file.txt"), "base\nfeature\nB\n");
    git(f.work, "commit", "-am", "B");
    const b = git(f.work, "rev-parse", "HEAD");
    git(f.work, "push", "origin", `${b}:refs/heads/preload-b`);
    const firstRun = queueJiggy(f, "feature", f.head);
    const started = path.join(f.tmp, "first-a-started");
    const release = path.join(f.tmp, "first-a-release");
    const stub = path.join(f.tmp, "blocking-jiggy-ci");
    writeFileSync(
      stub,
      `#!/usr/bin/env bash
set -euo pipefail
if [ ! -f ${JSON.stringify(started)} ]; then
  touch ${JSON.stringify(started)}
  while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.02; done
fi
`,
    );
    chmodSync(stub, 0o755);
    const env = { ...f.env, FORGE_JIGGY_CI_VM: stub };
    const child = spawn(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head, firstRun], {
      env,
      stdio: "ignore",
    });
    const completion = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    waitFor(() => existsSync(started), "first Jiggy A did not start");

    git(f.bare, "update-ref", "refs/heads/feature", b, f.head);
    const bRun = queueJiggy(f, "feature", b);
    git(f.bare, "update-ref", "refs/heads/feature", f.head, b);
    const finalRun = queueJiggy(f, "feature", f.head);
    assert.notEqual(firstRun, bRun);
    assert.notEqual(firstRun, finalRun);
    writeFileSync(release, "");
    assert.equal(await completion, 0);
    assert.equal(stateValue(f, "feature", "run_id"), finalRun);
    assert.equal(stateValue(f, "feature", "status"), "queued");

    run(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head, finalRun], { env });
    assert.equal(stateValue(f, "feature", "run_id"), finalRun);
    assert.equal(stateValue(f, "feature", "status"), "pass");
  } finally {
    writeFileSync(path.join(f.tmp, "first-a-release"), "", { flag: "a" });
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Jiggy rechecks fetched master ancestry before merging", () => {
  const f = fixture("jiggy");
  try {
    const passing = path.join(f.tmp, "passing-jiggy-ci");
    writeFileSync(passing, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(passing, 0o755);
    run(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head], {
      env: { ...f.env, FORGE_JIGGY_CI_VM: passing },
    });
    git(f.work, "checkout", "master");
    writeFileSync(path.join(f.work, "advanced.txt"), "advanced\n");
    git(f.work, "add", "advanced.txt");
    git(f.work, "commit", "-m", "advance during Jiggy merge");
    const advanced = git(f.work, "rev-parse", "HEAD");
    git(f.work, "push", "origin", `${advanced}:refs/heads/preload-advanced`);
    const advance = path.join(f.tmp, "advance-before-fetch");
    writeFileSync(advance, `#!/usr/bin/env bash\ngit -C "$1" update-ref refs/heads/master ${advanced}\n`);
    chmodSync(advance, 0o755);
    const result = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], {
      env: { ...f.env, FORGE_TEST_BEFORE_JIGGY_FETCH: advance },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /master moved beyond tested ancestry/);
    assert.equal(git(f.bare, "rev-parse", "master"), advanced);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Jiggy keeps two CI lanes, branch state, and stale deploy callback behavior", () => {
  const f = fixture("jiggy");
  try {
    const calls = path.join(f.tmp, "jiggy-ci-calls");
    const ciStub = path.join(f.tmp, "jiggy-ci-stub");
    writeFileSync(ciStub, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >${JSON.stringify(calls)}\n`);
    chmodSync(ciStub, 0o755);
    run(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head], {
      env: { ...f.env, FORGE_JIGGY_CI_VM: ciStub },
    });
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [
      f.head,
      "bash scripts/ci/npm_ci_cached.sh && just ci-fast",
      "bash scripts/ci/npm_ci_cached.sh && just ci-browser",
    ]);
    assert.equal(stateValue(f, "feature", "status"), "pass");

    git(f.work, "checkout", "master");
    writeFileSync(path.join(f.work, "new-master.txt"), "new\n");
    git(f.work, "add", "new-master.txt");
    git(f.work, "commit", "-m", "new master");
    git(f.work, "push", "origin", "master");
    const current = git(f.work, "rev-parse", "HEAD");
    const callback = path.join(f.tmp, "callback");
    const sshStub = path.join(f.tmp, "ssh-stub");
    writeFileSync(sshStub, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >${JSON.stringify(callback)}\n`);
    chmodSync(sshStub, 0o755);
    run(path.join(ROOT, "bin", "forge-deploy"), [f.base], {
      env: {
        ...f.env,
        FORGE_DEPLOY_HOST: "lab",
        FORGE_DEPLOY_PATH: "/deploy/jiggy",
        FORGE_SSH_BIN: sshStub,
      },
    });
    assert.equal(git(f.github, "rev-parse", "master"), current);
    assert.equal(readFileSync(callback, "utf8").trim(), `-o BatchMode=yes lab /deploy/jiggy ${f.base}`);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Jiggy review generation uses trusted git state and the shared VM lock", () => {
  const f = fixture("jiggy");
  try {
    const victim = path.join(f.tmp, "review-victim");
    mkdirSync(victim);
    symlinkSync(victim, path.join(f.work, ".forge-codex"));
    git(f.work, "add", ".forge-codex");
    git(f.work, "commit", "-m", "malicious codex symlink");
    git(f.work, "push", "origin", "feature");
    const sha = git(f.work, "rev-parse", "HEAD");
    const prompt = path.join(f.tmp, "prompt.txt");
    writeFileSync(prompt, "review\n");
    const stub = path.join(f.tmp, "v-stub");
    writeFileSync(stub, '#!/usr/bin/env bash\n[ "$1" != up ] || echo review-vm\n');
    chmodSync(stub, 0o755);
    run(path.join(ROOT, "bin", "forge-codex-vm"), [sha, prompt], {
      env: { ...f.env, FORGE_V_BIN: stub },
    });
    assert.equal(existsSync(path.join(victim, "prompt.txt")), false);
    for (const script of ["forge-ci-vm", "forge-codex-vm", "forge-workgraph-ci-vm"]) {
      assert.match(readFileSync(path.join(ROOT, "bin", script), "utf8"), /exec 9>"\$V_BOOT_LOCK"/);
    }
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});
