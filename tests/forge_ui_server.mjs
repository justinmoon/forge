// Playwright webServer wrapper for forge-ui: seeds a throwaway FORGE_DIR
// with a branch state + tutorial review fixture and a stub codex binary, so
// the spec exercises the real page and chat flow without lab or a model.
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tmp = await mkdtemp(path.join(os.tmpdir(), "forge-ui-playwright-"));
const forgeDir = path.join(tmp, "forge");
await mkdir(path.join(forgeDir, "state"), { recursive: true });
await mkdir(path.join(forgeDir, "reviews"), { recursive: true });

const sha = "abc123abc123abc123abc123abc123abc123abc1";
await writeFile(
  path.join(forgeDir, "state", "test-branch.state"),
  `branch=test-branch\nsha=${sha}\nstatus=pass\nlog=\nupdated=${Math.floor(Date.now() / 1000)}\n`,
);

const review = {
  branch: "test-branch",
  sha,
  generatedAt: new Date().toISOString(),
  sessionId: "fixture-session-1",
  review: {
    summary: "Adds a **greeting** module and wires it into the app.",
    steps: [
      {
        title: "Add the greeting module",
        intent: "Provide a reusable greeting",
        affected_files: ["src/greet.ts"],
        evidence_snippets: ["@@ -0,0 +1,3 @@\n+export function greet(name) {\n+  return `hi ${name}`;\n+}"],
        body_markdown: "A new `greet` function returns a greeting string.",
      },
      {
        title: "Use the greeting in main",
        intent: "Actually greet the user",
        affected_files: ["src/main.ts"],
        evidence_snippets: ["-console.log('hello');\n+console.log(greet('world'));"],
        body_markdown: "Main now calls `greet` instead of a bare log.",
      },
    ],
    risks: ["`greet` does not escape `name` — see src/greet.ts"],
  },
  diff: `diff --git a/src/greet.ts b/src/greet.ts
new file mode 100644
--- /dev/null
+++ b/src/greet.ts
@@ -0,0 +1,3 @@
+export function greet(name) {
+  return \`hi \${name}\`;
+}
`,
};
await writeFile(path.join(forgeDir, "reviews", "test-branch.json"), JSON.stringify(review, null, 2));

const stub = path.join(tmp, "codex-vm-stub");
await writeFile(
  stub,
  `#!/usr/bin/env bash
echo '{"type":"thread.started","thread_id":"fixture-session-2"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Stub reply: step 2 swaps the log for greet()."}}'
`,
);
await chmod(stub, 0o755);

process.env.FORGE_DIR = forgeDir;
process.env.FORGE_CODEX_VM = stub;
await import("../server/index.ts");
