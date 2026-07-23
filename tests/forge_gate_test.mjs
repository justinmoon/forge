import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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

function branchKey(f, branch) {
  return f.env.FORGE_REPOSITORY === "workgraph"
    ? `branch-${createHash("sha256").update(branch).digest("hex")}`
    : branch;
}

function branchStatePath(f, branch) {
  return path.join(f.forgeDir, "state", `${branchKey(f, branch)}.state`);
}

function writeState(f, sha, status = "pass", branch = "feature") {
  const log = path.join(f.forgeDir, "logs", `${sha}.log`);
  mkdirSync(path.dirname(log), { recursive: true });
  writeFileSync(
    branchStatePath(f, branch),
    `repository=${f.env.FORGE_REPOSITORY}\nbranch=${branch}\nsha=${sha}\nstatus=${status}\nlog=${log}\nupdated=1\n`,
  );
}

function installHooks(f, { postReceive = false } = {}) {
  const hooks = path.join(f.bare, "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const name of postReceive ? ["update", "post-receive"] : ["update"]) {
    const hook = path.join(hooks, name);
    rmSync(hook, { force: true });
    symlinkSync(path.join(ROOT, "hooks", name), hook);
  }
}

function stateValue(f, branch, key) {
  const text = readFileSync(branchStatePath(f, branch), "utf8");
  return text.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1] ?? "";
}

test("a real Workgraph push cannot forge FORGE_MERGE alone", () => {
  const f = fixture();
  try {
    installHooks(f);
    git(f.work, "checkout", "master");
    git(f.work, "merge", "--no-ff", "-m", "forged merge", "feature");
    const forged = git(f.work, "rev-parse", "HEAD");
    const result = attempt("git", ["push", "origin", `${forged}:master`], {
      cwd: f.work,
      env: { ...f.env, FORGE_REPOSITORY: "jiggy", FORGE_MERGE: "1" },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Workgraph master requires the strict merge gate/);
    assert.equal(git(f.bare, "rev-parse", "master"), f.base);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("hook registration wins over inherited repository and path settings", () => {
  const f = fixture();
  try {
    const wrong = path.join(f.tmp, "wrong-forge");
    mkdirSync(path.join(wrong, "state"), { recursive: true });
    const deleteState =
      `repository=workgraph\nbranch=feature\nsha=${"0".repeat(40)}\nold_sha=${f.head}\n` +
      "status=deleting\nrun_id=delete-test\n";
    writeFileSync(branchStatePath(f, "feature"), deleteState);
    const queues = path.join(f.forgeDir, "state", "queues");
    mkdirSync(queues);
    writeFileSync(path.join(queues, `receive-authority-test-${branchKey(f, "feature")}.state`), deleteState);
    writeFileSync(path.join(wrong, "state", "feature.state"), "inherited\n");
    const result = attempt(path.join(ROOT, "hooks", "post-receive"), [], {
      cwd: f.bare,
      input: `${f.head} ${"0".repeat(40)} refs/heads/feature\n`,
      env: {
        ...CLEAN_ENV,
        HOME: f.tmp,
        GIT_DIR: ".",
        FORGE_REPOSITORY: "jiggy",
        FORGE_DIR: wrong,
        FORGE_BARE_REPO: path.join(f.tmp, "wrong.git"),
        FORGE_RECEIVE_ID: "authority-test",
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(branchStatePath(f, "feature")), false);
    assert.equal(readFileSync(path.join(wrong, "state", "feature.state"), "utf8"), "inherited\n");
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("setup registers each bare repo and its authoritative state path", () => {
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
      const stateDir = path.join(home, repository === "workgraph" ? "forge-workgraph" : "forge");
      assert.equal(git(bare, "config", "forge.repository"), repository);
      assert.equal(git(bare, "config", "forge.stateDir"), stateDir);
      assert.equal(git(bare, "remote", "get-url", "github"), mirror);
      assert.equal(readlinkSync(path.join(bare, "hooks", "update")), path.join(ROOT, "hooks", "update"));
      assert.equal(readlinkSync(path.join(bare, "hooks", "post-receive")), path.join(ROOT, "hooks", "post-receive"));
    } finally {
      rmSync(source.tmp, { recursive: true, force: true });
    }
  }
});

test("Workgraph CI records full commits and stale runs cannot publish", () => {
  const f = fixture();
  try {
    const calls = path.join(f.tmp, "calls");
    const stub = path.join(f.tmp, "workgraph-ci-stub");
    writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>${JSON.stringify(calls)}\nexit "\${STUB_RC:-0}"\n`);
    chmodSync(stub, 0o755);
    const env = { ...f.env, FORGE_WORKGRAPH_CI_VM: stub };
    run(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head], { env });
    assert.equal(readFileSync(calls, "utf8").trim(), f.head);
    assert.equal(stateValue(f, "feature", "sha"), f.head);
    assert.equal(stateValue(f, "feature", "status"), "pass");
    assert.match(readFileSync(path.join(f.forgeDir, "state", "commits", `${f.head}.state`), "utf8"), /status=pass/);

    writeFileSync(path.join(f.work, "file.txt"), "base\nfeature\nnew head\n");
    git(f.work, "commit", "-am", "new head");
    git(f.work, "push", "origin", "feature");
    run(path.join(ROOT, "bin", "forge-ci"), ["feature", f.head], { env });
    assert.match(
      readFileSync(path.join(f.forgeDir, "state", "commits", `${f.head}.state`), "utf8"),
      /status=superseded/,
    );
    assert.equal(stateValue(f, "feature", "sha"), f.head);
    assert.equal(stateValue(f, "feature", "status"), "pass");
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("post-receive queues A -> B -> A by run id before old CI can finish", () => {
  const f = fixture();
  const releases = [];
  try {
    writeFileSync(path.join(f.work, "file.txt"), "base\nfeature\nB\n");
    git(f.work, "commit", "-am", "B");
    const b = git(f.work, "rev-parse", "HEAD");
    git(f.work, "push", "origin", "feature");
    git(f.bare, "update-ref", "refs/heads/feature", f.base);
    installHooks(f, { postReceive: true });
    const counter = path.join(f.tmp, "counter");
    const stub = path.join(f.tmp, "blocking-ci");
    writeFileSync(
      stub,
      `#!/usr/bin/env bash
set -euo pipefail
exec 9>${JSON.stringify(`${counter}.lock`)}
flock 9
n=0; [ ! -f ${JSON.stringify(counter)} ] || n=$(cat ${JSON.stringify(counter)})
n=$((n + 1)); printf '%s' "$n" >${JSON.stringify(counter)}
flock -u 9
while [ ! -f ${JSON.stringify(path.join(f.tmp, "release"))}-$n ]; do sleep 0.02; done
printf done >${JSON.stringify(path.join(f.tmp, "done"))}-$n
`,
    );
    chmodSync(stub, 0o755);
    const pushEnv = { ...f.env, FORGE_WORKGRAPH_CI_VM: stub };

    run("git", ["push", "origin", `${f.head}:feature`], { cwd: f.work, env: pushEnv });
    waitFor(() => existsSync(counter) && readFileSync(counter, "utf8") === "1", "first A CI did not start");
    const firstRun = stateValue(f, "feature", "run_id");

    run("git", ["push", "origin", `${b}:feature`], { cwd: f.work, env: pushEnv });
    waitFor(() => readFileSync(counter, "utf8") === "2", "B CI did not start");
    run("git", ["push", "--force", "origin", `${f.head}:feature`], { cwd: f.work, env: pushEnv });
    waitFor(() => readFileSync(counter, "utf8") === "3", "second A CI did not start");

    assert.equal(stateValue(f, "feature", "sha"), f.head);
    assert.notEqual(stateValue(f, "feature", "run_id"), firstRun);
    assert.notEqual(stateValue(f, "feature", "status"), "pass");
    const finalRun = stateValue(f, "feature", "run_id");

    writeFileSync(path.join(f.tmp, "release-1"), "");
    releases.push(1);
    waitFor(() => existsSync(path.join(f.tmp, "done-1")), "old A CI did not finish");
    waitFor(() => stateValue(f, "feature", "run_id") === finalRun, "old A replaced final run");
    assert.notEqual(stateValue(f, "feature", "status"), "pass");
    const blocked = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /not 'pass'/);

    for (const n of [2, 3]) {
      writeFileSync(path.join(f.tmp, `release-${n}`), "");
      releases.push(n);
    }
    waitFor(() => stateValue(f, "feature", "status") === "pass", "final A CI did not pass");
    assert.equal(stateValue(f, "feature", "run_id"), finalRun);
  } finally {
    for (let n = 1; n <= 8; n++) writeFileSync(path.join(f.tmp, `release-${n}`), "", { flag: "a" });
    waitFor(() => releases.every((n) => existsSync(path.join(f.tmp, `done-${n}`))), "released CI did not stop", 1000);
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Workgraph invalidates a repeated head before paused post-receive can queue it", async () => {
  const f = fixture();
  try {
    writeState(f, f.head, "pass");
    writeFileSync(path.join(f.work, "file.txt"), "base\nfeature\nB\n");
    git(f.work, "commit", "-am", "B");
    const b = git(f.work, "rev-parse", "HEAD");
    git(f.work, "push", "origin", `${b}:refs/heads/preload`);

    installHooks(f);
    const paused = path.join(f.tmp, "post-paused");
    const release = path.join(f.tmp, "post-release");
    const wrapper = path.join(f.bare, "hooks", "post-receive");
    writeFileSync(
      wrapper,
      `#!/usr/bin/env bash
set -euo pipefail
export FORGE_RECEIVE_ID="$PPID"
read -r old new ref
if [ "$new" = ${JSON.stringify(f.head)} ]; then
  touch ${JSON.stringify(paused)}
  while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.02; done
fi
printf '%s %s %s\\n' "$old" "$new" "$ref" | ${JSON.stringify(path.join(ROOT, "hooks", "post-receive"))}
`,
    );
    chmodSync(wrapper, 0o755);
    const stub = path.join(f.tmp, "passing-ci");
    writeFileSync(stub, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(stub, 0o755);
    const pushEnv = { ...f.env, FORGE_WORKGRAPH_CI_VM: stub };

    run("git", ["push", "--force", "origin", `${b}:feature`], { cwd: f.work, env: pushEnv });
    waitFor(() => stateValue(f, "feature", "status") === "pass", "B CI did not pass");

    const child = spawn("git", ["push", "--force", "origin", `${f.head}:feature`], {
      cwd: f.work,
      env: pushEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const completion = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code));
    });
    waitFor(() => existsSync(paused), "post-receive did not pause");
    assert.equal(git(f.bare, "rev-parse", "feature"), f.head);
    assert.equal(stateValue(f, "feature", "sha"), f.head);
    assert.equal(stateValue(f, "feature", "status"), "queued");
    assert.notEqual(stateValue(f, "feature", "run_id"), "");
    const blocked = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /not 'pass'/);

    writeFileSync(release, "");
    assert.equal(await completion, 0, stderr);
    waitFor(() => stateValue(f, "feature", "status") === "pass", "repeated A CI did not pass");
  } finally {
    writeFileSync(path.join(f.tmp, "post-release"), "", { flag: "a" });
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("a failed Workgraph ref publication leaves its queued state fail-closed", () => {
  const f = fixture();
  try {
    writeState(f, f.head, "pass");
    writeFileSync(path.join(f.work, "file.txt"), "base\nfeature\nunpublished\n");
    git(f.work, "commit", "-am", "unpublished");
    const unpublished = git(f.work, "rev-parse", "HEAD");
    git(f.work, "push", "origin", `${unpublished}:refs/heads/preload`);
    const result = attempt(path.join(ROOT, "hooks", "update"), ["refs/heads/feature", f.head, unpublished], {
      cwd: f.bare,
      env: { ...f.env, GIT_DIR: "." },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git(f.bare, "rev-parse", "feature"), f.head);
    assert.equal(stateValue(f, "feature", "sha"), unpublished);
    assert.equal(stateValue(f, "feature", "status"), "queued");
    const blocked = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
    assert.notEqual(blocked.status, 0);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("all runners select one host-wide v up lock", () => {
  const jiggy = fixture("jiggy");
  const workgraph = fixture();
  try {
    const home = path.join(jiggy.tmp, "shared-home");
    mkdirSync(home);
    const probe = 'source "$1"; printf "%s" "$V_BOOT_LOCK"';
    const jiggyLock = run("bash", ["-c", probe, "probe", path.join(ROOT, "bin", "forge-lib.sh")], {
      env: { ...jiggy.env, HOME: home },
    });
    const workgraphLock = run("bash", ["-c", probe, "probe", path.join(ROOT, "bin", "forge-lib.sh")], {
      env: { ...workgraph.env, HOME: home },
    });
    assert.equal(jiggyLock, path.join(home, "forge-vm-boot.lock"));
    assert.equal(workgraphLock, jiggyLock);
    for (const script of ["forge-ci-vm", "forge-codex-vm", "forge-workgraph-ci-vm"]) {
      const text = readFileSync(path.join(ROOT, "bin", script), "utf8");
      assert.match(text, /exec 9>"\$V_BOOT_LOCK"/);
      assert.doesNotMatch(text, /FORGE_DIR\/vm-boot\.lock/);
    }
  } finally {
    rmSync(jiggy.tmp, { recursive: true, force: true });
    rmSync(workgraph.tmp, { recursive: true, force: true });
  }
});

test("Jiggy review and Workgraph CI serialize v up across repositories", async () => {
  const jiggy = fixture("jiggy");
  const workgraph = fixture();
  try {
    const home = path.join(jiggy.tmp, "shared-home");
    const marker = path.join(home, "in-up");
    const overlap = path.join(home, "overlap");
    const stub = path.join(home, "v-stub");
    const prompt = path.join(home, "prompt.txt");
    mkdirSync(home);
    writeFileSync(prompt, "review this\n");
    writeFileSync(
      stub,
      `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = up ]; then
  if ! mkdir ${JSON.stringify(marker)} 2>/dev/null; then touch ${JSON.stringify(overlap)}; fi
  sleep 0.3
  rmdir ${JSON.stringify(marker)} 2>/dev/null || true
  printf '%s-vm\\n' "$2"
fi
`,
    );
    chmodSync(stub, 0o755);
    const launch = (file, args, env) =>
      new Promise((resolve, reject) => {
        const child = spawn(file, args, { env, stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stderr }));
      });
    const common = { HOME: home, FORGE_V_BIN: stub };
    const [workgraphResult, jiggyResult] = await Promise.all([
      launch(path.join(ROOT, "bin", "forge-workgraph-ci-vm"), [workgraph.head], {
        ...workgraph.env,
        ...common,
      }),
      launch(path.join(ROOT, "bin", "forge-codex-vm"), [jiggy.head, prompt], {
        ...jiggy.env,
        ...common,
      }),
    ]);
    assert.equal(workgraphResult.code, 0, workgraphResult.stderr);
    assert.equal(jiggyResult.code, 0, jiggyResult.stderr);
    assert.equal(existsSync(overlap), false);
  } finally {
    rmSync(jiggy.tmp, { recursive: true, force: true });
    rmSync(workgraph.tmp, { recursive: true, force: true });
  }
});

test("Jiggy review files stay in trusted git state despite a tracked symlink", () => {
  const f = fixture("jiggy");
  try {
    const victim = path.join(f.tmp, "review-victim");
    mkdirSync(victim);
    symlinkSync(victim, path.join(f.work, ".forge-codex"));
    git(f.work, "add", ".forge-codex");
    git(f.work, "commit", "-m", "malicious forge codex symlink");
    git(f.work, "push", "origin", "feature");
    const sha = git(f.work, "rev-parse", "HEAD");
    const prompt = path.join(f.tmp, "prompt.txt");
    const schema = path.join(f.tmp, "schema.json");
    writeFileSync(prompt, "trusted prompt\n");
    writeFileSync(schema, "{}\n");
    const calls = path.join(f.tmp, "review-v-calls");
    const stub = path.join(f.tmp, "review-v-stub");
    writeFileSync(
      stub,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >>${JSON.stringify(calls)}
if [ "$1" = up ]; then
  echo jiggy-review-vm
elif [[ "$*" == *'.git/forge-codex/run.sh'* ]]; then
  test -f .git/forge-codex/run.sh
  grep -q 'trusted prompt' .git/forge-codex/prompt.txt
  test -f .git/forge-codex/schema.json
fi
`,
    );
    chmodSync(stub, 0o755);
    run(path.join(ROOT, "bin", "forge-codex-vm"), [sha, prompt, schema], {
      env: { ...f.env, FORGE_V_BIN: stub },
    });
    assert.equal(existsSync(path.join(victim, "prompt.txt")), false);
    assert.equal(existsSync(path.join(victim, "run.sh")), false);
    assert.match(readFileSync(calls, "utf8"), /bash \/host-repo\/\.git\/forge-codex\/run\.sh/);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Workgraph runner uses exact QEMU flags and never writes through a tracked symlink", () => {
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
case "$1" in
  up) echo fresh-workgraph-vm ;;
  down) ;;
esac
`,
    );
    chmodSync(stub, 0o755);
    run(path.join(ROOT, "bin", "forge-workgraph-ci-vm"), [sha], {
      env: { ...f.env, FORGE_V_BIN: stub },
    });
    const lines = readFileSync(calls, "utf8").trim().split("\n");
    assert.equal(lines[0], "up workgraph-ci --qemu --no-prewarm-devshell --local --no-ssh --no-tmux-window --mem 6G");
    assert.equal(lines[1].startsWith("exec fresh-workgraph-vm -- for _ in $(seq 1 120)"), true);
    assert.equal(
      lines[2],
      `exec fresh-workgraph-vm -- cd /host-repo && test "$(git rev-parse HEAD)" = ${sha} && exec nix develop -c just pre-merge`,
    );
    assert.equal(lines[3], "down fresh-workgraph-vm -f");
    assert.equal(existsSync(path.join(victim, "run.sh")), false);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Workgraph branch keys do not collide, identity is checked, and deletion is exact", () => {
  const f = fixture();
  try {
    git(f.work, "checkout", "-B", "topic-x", "master");
    writeFileSync(path.join(f.work, "dash.txt"), "dash\n");
    git(f.work, "add", "dash.txt");
    git(f.work, "commit", "-m", "dash branch");
    git(f.work, "push", "origin", "topic-x");
    const dash = git(f.work, "rev-parse", "HEAD");

    git(f.work, "checkout", "-B", "topic/x", "master");
    writeFileSync(path.join(f.work, "slash.txt"), "slash\n");
    git(f.work, "add", "slash.txt");
    git(f.work, "commit", "-m", "slash branch");
    git(f.work, "push", "origin", "topic/x");
    const slash = git(f.work, "rev-parse", "HEAD");
    const stub = path.join(f.tmp, "passing-ci");
    writeFileSync(stub, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(stub, 0o755);
    const env = { ...f.env, FORGE_WORKGRAPH_CI_VM: stub };
    run(path.join(ROOT, "bin", "forge-ci"), ["topic-x", dash], { env });
    run(path.join(ROOT, "bin", "forge-ci"), ["topic/x", slash], { env });

    const dashState = branchStatePath(f, "topic-x");
    const slashState = branchStatePath(f, "topic/x");
    assert.notEqual(dashState, slashState);
    assert.equal(stateValue(f, "topic-x", "branch"), "topic-x");
    assert.equal(stateValue(f, "topic/x", "branch"), "topic/x");
    writeFileSync(dashState, readFileSync(dashState, "utf8").replace("branch=topic-x", "branch=topic/x"));
    const mismatched = attempt(path.join(ROOT, "bin", "forge-merge"), ["topic-x"], { env: f.env });
    assert.notEqual(mismatched.status, 0);
    assert.match(mismatched.stderr, /state identity does not match/);

    installHooks(f, { postReceive: true });
    git(f.work, "push", "origin", "--delete", "topic/x");
    assert.equal(existsSync(slashState), false);
    assert.equal(existsSync(dashState), true);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Workgraph update gate rejects pass state with the wrong stored identity", () => {
  const f = fixture();
  try {
    writeState(f, f.head, "pass");
    const statePath = branchStatePath(f, "feature");
    writeFileSync(statePath, readFileSync(statePath, "utf8").replace("repository=workgraph", "repository=jiggy"));
    git(f.work, "checkout", "master");
    git(f.work, "merge", "--no-ff", "-m", "candidate", "feature");
    const candidate = git(f.work, "rev-parse", "HEAD");
    git(f.work, "push", "origin", `${candidate}:refs/heads/candidate`);
    writeFileSync(
      path.join(f.forgeDir, "state", "mirror-pending.state"),
      `repository=workgraph\nsha=${candidate}\nprevious=${f.base}\nupdated=1\n`,
    );
    const result = attempt(path.join(ROOT, "hooks", "update"), ["refs/heads/master", f.base, candidate], {
      cwd: f.bare,
      env: {
        ...f.env,
        GIT_DIR: ".",
        FORGE_MERGE: "1",
        FORGE_TESTED_REF: "refs/heads/feature",
        FORGE_TESTED_SHA: f.head,
        FORGE_EXPECTED_MASTER: f.base,
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /identity/);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Workgraph merge rejects failing, stale, forced, and untested heads", () => {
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
    writeFileSync(path.join(ancestry.work, "master.txt"), "advance\n");
    git(ancestry.work, "add", "master.txt");
    git(ancestry.work, "commit", "-m", "advance master");
    git(ancestry.work, "push", "origin", "master");
    result = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: ancestry.env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /master has advanced past feature/);
  } finally {
    for (const f of [failing, stale, ancestry]) rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("passing Workgraph merge lands tested tree, mirrors, and clears pending state", () => {
  const f = fixture();
  try {
    installHooks(f);
    writeState(f, f.head);
    const output = run(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
    const master = git(f.bare, "rev-parse", "master");
    assert.equal(git(f.github, "rev-parse", "master"), master);
    assert.equal(git(f.bare, "rev-parse", "master^2"), f.head);
    assert.match(output, /mirrored/);
    assert.equal(existsSync(path.join(f.forgeDir, "state", "mirror-pending.state")), false);
    assert.match(readFileSync(branchStatePath(f, "deploy"), "utf8"), /status=pass/);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("failed mirror stays pending, blocks merges, and retry recovers after restart", () => {
  const f = fixture();
  try {
    installHooks(f);
    writeState(f, f.head);
    const goodMirror = git(f.bare, "remote", "get-url", "github");
    git(f.bare, "remote", "set-url", "github", path.join(f.tmp, "missing", "github.git"));
    const failed = attempt(path.join(ROOT, "bin", "forge-merge"), ["feature"], { env: f.env });
    assert.notEqual(failed.status, 0);
    const master = git(f.bare, "rev-parse", "master");
    const pending = path.join(f.forgeDir, "state", "mirror-pending.state");
    assert.equal(stateValue(f, "deploy", "status"), "fail");
    assert.match(readFileSync(pending, "utf8"), new RegExp(`sha=${master}`));

    git(f.work, "fetch", "origin");
    git(f.work, "checkout", "-B", "next", "origin/master");
    writeFileSync(path.join(f.work, "next.txt"), "next\n");
    git(f.work, "add", "next.txt");
    git(f.work, "commit", "-m", "next");
    git(f.work, "push", "origin", "next");
    const next = git(f.work, "rev-parse", "HEAD");
    writeState(f, next, "pass", "next");
    const blocked = attempt(path.join(ROOT, "bin", "forge-merge"), ["next"], { env: f.env });
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /pending GitHub mirror/);
    assert.equal(git(f.bare, "rev-parse", "master"), master);

    git(f.bare, "remote", "set-url", "github", goodMirror);
    const retried = run(path.join(ROOT, "bin", "forge-retry-mirror"), [], { env: f.env });
    assert.match(retried, /mirrored/);
    assert.equal(git(f.github, "rev-parse", "master"), master);
    assert.equal(existsSync(pending), false);
    assert.equal(stateValue(f, "deploy", "status"), "pass");
    assert.match(run(path.join(ROOT, "bin", "forge-retry-mirror"), [], { env: f.env }), /no pending mirror/);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("an older detached Jiggy deploy still mirrors current master and invokes its callback", () => {
  const f = fixture("jiggy");
  try {
    const oldMaster = f.base;
    git(f.work, "checkout", "master");
    writeFileSync(path.join(f.work, "new-master.txt"), "new\n");
    git(f.work, "add", "new-master.txt");
    git(f.work, "commit", "-m", "new master");
    git(f.work, "push", "origin", "master");
    const currentMaster = git(f.work, "rev-parse", "HEAD");
    const calls = path.join(f.tmp, "callback-calls");
    const sshStub = path.join(f.tmp, "ssh-stub");
    writeFileSync(sshStub, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >${JSON.stringify(calls)}\n`);
    chmodSync(sshStub, 0o755);
    run(path.join(ROOT, "bin", "forge-deploy"), [oldMaster], {
      env: {
        ...f.env,
        FORGE_DEPLOY_HOST: "lab",
        FORGE_DEPLOY_PATH: "/deploy/jiggy",
        FORGE_SSH_BIN: sshStub,
      },
    });
    assert.equal(git(f.github, "rev-parse", "master"), currentMaster);
    assert.equal(readFileSync(calls, "utf8").trim(), `-o BatchMode=yes lab /deploy/jiggy ${oldMaster}`);
    assert.equal(stateValue(f, "deploy", "sha"), oldMaster);
    assert.equal(stateValue(f, "deploy", "status"), "pass");
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("Jiggy keeps its two CI lanes and state layout", () => {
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
    assert.equal(stateValue(f, "feature", "status"), "pass");
    assert.match(readFileSync(path.join(f.forgeDir, "state", "feature.state"), "utf8"), /logs\/feature-/);
    assert.equal(existsSync(path.join(f.forgeDir, "state", "commits")), false);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});
