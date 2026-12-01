import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { cleanup, createInstalledProject, git, sourceRoot } from "./helpers.mjs";
import { exists } from "../src/filesystem.mjs";

const sourceEntrypoint = path.join(sourceRoot, ".ai-harness", "bin", "harness.mjs");

function runCli(entrypoint, cwd, args, expectedStatus = 0) {
  const result = spawnSync(process.execPath, [entrypoint, ...args], {
    cwd,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 30000,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `CLI ${args.join(" ")} exited ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
  );
  return result;
}

function jsonOutput(result, stream = "stdout") {
  return JSON.parse(result[stream]);
}

test("audit-contract: missing text options cannot create a work item with invented input", async () => {
  const root = await createInstalledProject();
  try {
    const entry = path.join(root, ".ai-harness/bin/harness.mjs"), id = "TEXT-OPTIONS";
    const base = ["begin", "--id", id, "--type", "ITERATION", "--title", "Check text options",
      "--input", "user request", "--acceptance", "preserve user intent", "--authorization-source", "local test",
      "--risk", "low", "--approach", "check argument values", "--database-evidence", "no persistence",
      "--writes", "feature.test.mjs", "--verify", "node --test feature.test.mjs", "--docs", "N/A: test only"];
    const item = path.join(root, ".ai-harness/work-items", id);
    for (const [key, args] of [["acceptance", ["--acceptance"]], ["input", ["--input", "  "]],
      ["verify", ["--verify", "--verify", "node --test feature.test.mjs"]], ["version", ["--version="]],
      ["title", ["--title", "--title", "later valid title"]]]) {
      const error = jsonOutput(runCli(entry, root, [...base, ...args, "--json"], 1), "stderr");
      assert.equal(error.code, "OPTION_REQUIRED");
      assert.ok(error.message.includes("--" + key));
      assert.equal(await exists(item), false);
    }
    runCli(entry, root, [...base, "--acceptance", "true", "--json"]);
    const state = JSON.parse(await readFile(path.join(item, "state.json"), "utf8"));
    assert.deepEqual(state.input.acceptance, ["preserve user intent", "true"]);
  } finally { await cleanup(root); }
});

test("duplicate single options cannot redirect a transition or report failure after writing", async () => {
  const root = await createInstalledProject();
  try {
    const entry = path.join(root, ".ai-harness/bin/harness.mjs"), ids = ["TARGET-A", "TARGET-B"];
    for (const id of ids) runCli(entry, root, ["start", "--id", id, "--type", "ITERATION", "--title", id,
      "--input", "fixture", "--acceptance", "first condition", "--acceptance", "second condition", "--authorization-source", "fixture", "--json"]);
    const snapshot = () => Promise.all(ids.flatMap(id => ["state.json", "events.jsonl"].map(file =>
      readFile(path.join(root, ".ai-harness/work-items", id, file), "utf8"))));
    const before = await snapshot();
    for (const args of [["transition", "--id", ids[0], `--id=${ids[1]}`, "--to", "BASELINING"],
      ["transition", "--id", ids[0], "--to", "BASELINING", "--json=false"],
      ["finish", "--id", ids[0], "--acceptance", "first verdict", "--acceptance", "second verdict"]]) {
      const error = jsonOutput(runCli(entry, root, [...args, "--json"], 1), "stderr");
      assert.equal(error.code, "INVALID_OPTION");
      assert.deepEqual(await snapshot(), before);
    }
    for (const id of ids) assert.deepEqual(jsonOutput(runCli(entry, root, ["show", "--id", id, "--json"])).state.input.acceptance,
      ["first condition", "second condition"]);
  } finally { await cleanup(root); }
});

test("finish command help is side-effect free and does not require a project", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ai-harness-finish-help-"));
  try {
    const before = await readdir(root);
    const direct = runCli(sourceEntrypoint, root, ["finish", "--help"]);
    const topic = runCli(sourceEntrypoint, root, ["help", "finish"]);
    for (const result of [direct, topic]) {
      assert.match(result.stdout, /AI Harness Runtime - finish/);
      assert.match(result.stdout, /--stage-command/);
      assert.equal(result.stderr, "");
    }
    assert.deepEqual(await readdir(root), before);
  } finally {
    await cleanup(root);
  }
});

for (const type of ["ITERATION", "BUGFIX"]) {
  test(`installed CLI supports compact ${type} and preserves its CI gate`, async () => {
    const root = await createInstalledProject();
    try {
      const entrypoint = path.join(root, ".ai-harness/bin/harness.mjs");
      const started = jsonOutput(runCli(entrypoint, root, [
        "begin", "--id", "COMPACT-CLI", "--type", type, "--title", "local change",
        "--input", "user request", "--acceptance", "regression passes",
        "--authorization-source", "user authorized local implementation", "--risk", "low",
        "--approach", "Update the bounded behavior and verify it.", "--database-evidence", "no persistence changes",
        "--writes", "feature.test.mjs", "--verify", "node --test feature.test.mjs",
        "--docs", "N/A: existing behavior documented", "--json",
        ...(type === "BUGFIX" ? ["--actual", "wrong result", "--expected", "documented result", "--reproduction", "run local regression"] : []),
      ]));
      assert.equal(started.status, "IMPLEMENTING");
      assert.equal(started.taskId, "T1");
      assert.equal(started.guide.executable, "node");
      const guide = jsonOutput(runCli(entrypoint, root, started.guide.args.slice(1)));
      assert.equal(guide.workItem.id, started.id);
      assert.equal(guide.task.id, started.taskId);
      assert.equal(guide.next.code, "implement-and-verify");
      await writeFile(path.join(root, "feature.test.mjs"), 'import assert from "node:assert/strict";\nassert.equal(2 + 2, 4);\n');
      const run = ["run", "--id", started.id, "--task", started.taskId, "--json"];
      const log = path.join(root, ".ai-harness/work-items", started.id, "evidence.jsonl");
      const logBytes = () => readFile(log).catch(error => { if (error.code !== "ENOENT") throw error; return null; });
      const before = await logBytes();
      const conflict = runCli(entrypoint, root, [...run, "--check", "V1", "--", "node", "--version"], 1);
      assert.equal(jsonOutput(conflict, "stderr").code, "CONFLICTING_CHECK_SELECTION");
      assert.deepEqual(await logBytes(), before, "ambiguous input must not execute either command or create evidence");
      assert.equal(jsonOutput(runCli(entrypoint, root, [...run, "--check", "V1"])).status, "pass");
      const command = jsonOutput(runCli(entrypoint, root, [
        "run", "--id", started.id, "--task", started.taskId, "--json", "--", process.execPath, "--test", "feature.test.mjs",
      ]));
      const done = jsonOutput(runCli(entrypoint, root, [
        "finish", "--id", started.id, "--command", command.id,
        "--verification", "local regression passes", "--review", "reviewed the complete diff and affected callers",
        "--documentation", "N/A: existing behavior documented", "--acceptance", "requested regression passes", "--cleanup", "none=isolated fixture only produced source and audit evidence", "--json",
        ...(type === "BUGFIX" ? [
          "--stage-evidence", "static=static-check fixture", "--stage-evidence", "sandbox=isolated-execution fixture",
          "--stage-evidence", "reproduction=local regression executed", "--stage-evidence", "regression=local suite executed",
          "--stage-command", `reproduction=${command.id}`, "--stage-command", `regression=${command.id}`,
        ] : []),
      ]));
      assert.equal(done.status, "DONE");
      assert.deepEqual(jsonOutput(runCli(entrypoint, root, ["check", "--ci", "--json"])).errors, []);
    } finally {
      await cleanup(root);
    }
  });
}

test("CLI guard uses stable allow, ask and deny exit codes", () => {
  assert.equal(runCli(sourceEntrypoint, sourceRoot, ["guard", "--", "node", "--version"], 0).status, 0);
  assert.equal(runCli(sourceEntrypoint, sourceRoot, ["guard", "--", "npm", "install", "left-pad"], 2).status, 2);
  assert.equal(runCli(sourceEntrypoint, sourceRoot, ["guard", "--", "git", "reset", "--hard"], 3).status, 3);
});

test("run --all infers one executable task but rejects zero or multiple candidates", async () => {
  const root = await createInstalledProject();
  try {
    const entrypoint = path.join(root, ".ai-harness/bin/harness.mjs");
    const id = "TASK-SELECTION";
    runCli(entrypoint, root, ["start", "--id", id, "--type", "ITERATION", "--title", "task selection", "--input", "fixture", "--acceptance", "selection is deterministic", "--authorization", "autonomous", "--authorization-source", "fixture authorization", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "BASELINING", "--json"]);
    runCli(entrypoint, root, ["baseline", "--id", id, "--evidence", "fixture baseline", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "SOLUTION_DESIGN", "--json"]);
    await writeFile(path.join(root, "selection-solution.md"), "# Selection\n\nNo persistence.\n");
    runCli(entrypoint, root, ["solution", "--id", id, "--document", "selection-solution.md", "--evidence", "bounded CLI fixture", "--json"]);
    runCli(entrypoint, root, ["database", "--id", id, "--impact", "none", "--evidence", "no persistence", "--json"]);
    runCli(entrypoint, root, ["plan-init", "--id", id, "--mode", "single", "--rationale", "exercise candidate count", "--json"]);
    runCli(entrypoint, root, ["batch-add", "--id", id, "--batch", "R1", "--title", "selection", "--risk", "medium", "--json"]);
    for (const task of ["T1", "T2"]) runCli(entrypoint, root, [
      "task-add", "--id", id, "--task", task, "--title", task, "--module", "fixture",
      "--writes", `${task.toLowerCase()}.txt`, "--verify", "node --version", "--docs", "N/A: fixture only",
      "--batch", "R1", "--risk", "medium", "--owner", "test", "--json",
    ]);
    runCli(entrypoint, root, ["plan-approve", "--id", id, "--approval-ref", "fixture authorization", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "PLANNED", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "IMPLEMENTING", "--json"]);

    const zero = jsonOutput(runCli(entrypoint, root, ["run", "--id", id, "--all", "--json"], 1), "stderr");
    assert.equal(zero.code, "TASK_SELECTION_REQUIRED");
    assert.deepEqual(zero.details.candidates, []);
    runCli(entrypoint, root, ["task-update", "--id", id, "--task", "T1", "--status", "IN_PROGRESS", "--json"]);
    runCli(entrypoint, root, ["task-update", "--id", id, "--task", "T2", "--status", "IN_PROGRESS", "--json"]);
    const multiple = jsonOutput(runCli(entrypoint, root, ["run", "--id", id, "--all", "--json"], 1), "stderr");
    assert.equal(multiple.code, "TASK_SELECTION_REQUIRED");
    assert.deepEqual(multiple.details.candidates.map(candidate => candidate.id), ["T1", "T2"]);
  } finally {
    await cleanup(root);
  }
});

test("task-edit can remove the last dependency only on an editable plan", async () => {
  const root = await createInstalledProject(), id = "EDIT-EDGES";
  try {
    const entry = path.join(root, ".ai-harness/bin/harness.mjs");
    const cli = (command, args, status = 0) => jsonOutput(runCli(entry, root, [command, "--id", id, ...args, "--json"], status), status ? "stderr" : "stdout");
    cli("begin", ["--type", "ITERATION", "--title", "edit dependencies", "--input", "fixture", "--acceptance", "edges match",
      "--authorization-source", "fixture", "--risk", "low", "--approach", "edit one edge", "--database-evidence", "no database",
      "--writes", "one.mjs", "--verify", "node --version", "--docs", "N/A: fixture"]);
    cli("replan", ["--reason", "add a task and revise its dependency"]);
    cli("task-add", ["--task", "T2", "--title", "dependent", "--module", "fixture", "--owner", "test", "--batch", "R1", "--risk", "low",
      "--writes", "two.mjs", "--verify", "node --version", "--docs", "N/A: fixture", "--blocked-by", "T1"]);
    const edit = ["--task", "T2"];
    assert.deepEqual(cli("task-edit", [...edit, "--title", "renamed"]).blockedBy, ["T1"]);
    const before = cli("show", []).plan;
    assert.deepEqual(before.tasks[0].blocks, ["T2"]);
    assert.equal(cli("task-edit", [...edit, "--clear-blocked-by", "--blocked-by", "T1"], 1).code, "INVALID_OPTION");
    assert.deepEqual(cli("show", []).plan, before);
    cli("task-edit", [...edit, "--clear-blocked-by"]);
    const [parent, child] = cli("show", []).plan.tasks;
    assert.deepEqual(parent.blocks, []);
    assert.deepEqual(child.blockedBy, []);
    assert.equal(child.status, "READY");
    cli("plan-approve", ["--approval-ref", "fixture"]);
    assert.equal(cli("task-edit", [...edit, "--clear-blocked-by"], 1).code, "PLAN_LOCKED");
  } finally { await cleanup(root); }
});

test("check --brief preserves complete CI diagnostics, range counts and exit status", async () => {
  const root = await createInstalledProject();
  try {
    const entry = path.join(root, ".ai-harness/bin/harness.mjs"), base = git(root, ["rev-parse", "HEAD"]).stdout.trim();
    const compare = (args, status) => {
      const full = jsonOutput(runCli(entry, root, ["check", ...args, "--json"], status));
      const brief = jsonOutput(runCli(entry, root, ["check", ...args, "--brief", "--json"], status));
      assert.deepEqual(brief, { ok: full.ok, errors: full.errors, warnings: full.warnings, details: {
        workItemCount: full.details.workItems.length, changedFileCount: full.details.changedFiles.length,
        allowedScopeCount: full.details.allowedScopes.length, ...(full.details.base ? { base: full.details.base, trivialDoc: full.details.trivialDoc } : {}),
      } });
      return brief;
    };
    assert.equal(compare(["--ci", "--base", base], 0).ok, true);
    runCli(entry, root, ["start", "--id", "OPEN", "--type", "ANALYSIS", "--title", "investigate", "--input", "fixture",
      "--acceptance", "answer", "--authorization-source", "fixture", "--json"]);
    assert.equal(compare([], 0).details.workItemCount, 1);
    await writeFile(path.join(root, "unowned.mjs"), "export {};\n");
    const failed = compare(["--ci", "--base", base], 1);
    assert.equal(failed.details.base, base);
    assert.ok(failed.errors.some(message => message.includes("unowned.mjs")));
    assert.ok(failed.errors.some(message => message.includes("OPEN:INTAKE")));
    assert.ok(failed.details.changedFileCount > 0);
  } finally { await cleanup(root); }
});

test("installed CLI records and binds ANALYSIS command evidence", async () => {
  const root = await createInstalledProject();
  try {
    const entrypoint = path.join(root, ".ai-harness/bin/harness.mjs");
    const id = "ANALYSIS-CLI";
    runCli(entrypoint, root, ["start", "--id", id, "--type", "ANALYSIS", "--title", "inspect runtime", "--input", "user question", "--acceptance", "answer is evidenced", "--authorization", "approval-required", "--authorization-source", "read-only question", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "BASELINING", "--json"]);
    runCli(entrypoint, root, ["baseline", "--id", id, "--evidence", "current checkout", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "ANALYZING", "--json"]);
    const command = jsonOutput(runCli(entrypoint, root, ["run", "--id", id, "--json", "--", process.execPath, "--version"]));
    const conclusion = jsonOutput(runCli(entrypoint, root, ["analysis-add", "--id", id, "--status", "PROVEN", "--conclusion", "runtime responds", "--command", command.id, "--json"]));
    assert.deepEqual(conclusion.commands, [command.id]);
    runCli(entrypoint, root, ["record", "--id", id, "--kind", "analysis", "--status", "pass", "--evidence", "answer is complete", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "ANSWERED", "--json"]);
    assert.equal(jsonOutput(runCli(entrypoint, root, ["check", "--ci", "--json"])).ok, true);
  } finally { await cleanup(root); }
});

test("invalid preview, confirmation and target options fail before touching the target", async () => {
  const target = await mkdtemp(path.join(tmpdir(), "ai-harness-cli-options-"));
  try {
    await writeFile(path.join(target, "AGENTS.md"), "project rules");
    for (const command of ["install", "uninstall"]) {
      const base = [command, "--target", target, "--json", ...(command === "uninstall" ? ["--confirm"] : [])];
      for (const args of [["--dryrun"], ["--dry-run=treu"], ["--dry-run", "--dry-run"], ["--target", target], ["extra"], ["--", "extra"]]) {
        const error = jsonOutput(runCli(sourceEntrypoint, sourceRoot, [...base, ...args], 1), "stderr");
        assert.ok(["INVALID_OPTION", "UNKNOWN_OPTION"].includes(error.code), error.code);
      }
    }
    assert.deepEqual(await readdir(target), ["AGENTS.md"]);
    assert.equal(await readFile(path.join(target, "AGENTS.md"), "utf8"), "project rules");
  } finally { await cleanup(target); }
});

test("CLI requires confirmation and uninstalls only from an independent source", async () => {
  const target = await mkdtemp(path.join(tmpdir(), "ai-harness-cli-uninstall-"));
  try {
    runCli(sourceEntrypoint, sourceRoot, ["install", "--target", target, "--json"]);
    const entrypoint = path.join(target, ".ai-harness", "bin", "harness.mjs");
    await mkdir(path.join(target, ".ai-harness", "work-items", "AUDIT-1"), { recursive: true });
    await writeFile(path.join(target, ".ai-harness", "work-items", "AUDIT-1", "state.json"), "{}\n", "utf8");

    const missingConfirmation = jsonOutput(runCli(sourceEntrypoint, sourceRoot, [
      "uninstall", "--target", target, "--json",
    ], 1), "stderr");
    assert.equal(missingConfirmation.code, "UNINSTALL_CONFIRMATION_REQUIRED");
    assert.equal(await exists(entrypoint), true);

    const selfUninstall = jsonOutput(runCli(entrypoint, target, [
      "uninstall", "--target", target, "--dry-run", "--json",
    ], 1), "stderr");
    assert.equal(selfUninstall.code, "UNINSTALL_SOURCE_EQUALS_TARGET");

    const preview = jsonOutput(runCli(sourceEntrypoint, sourceRoot, [
      "uninstall", "--target", target, "--dry-run", "--json",
    ]));
    assert.equal(preview.dryRun, true);
    assert.equal(await exists(entrypoint), true);

    const removed = jsonOutput(runCli(sourceEntrypoint, sourceRoot, [
      "uninstall", "--target", target, "--confirm", "--json",
    ]));
    assert.ok(removed.backup);
    assert.equal(await exists(entrypoint), false);
    assert.equal(await exists(path.join(target, ".ai-harness", "work-items", "AUDIT-1", "state.json")), true);
    assert.equal(await exists(path.join(target, removed.backup, ".ai-harness", "manifest.json")), true);

    runCli(sourceEntrypoint, sourceRoot, ["install", "--target", target, "--json"]);
    assert.equal(await exists(entrypoint), true);
  } finally {
    await cleanup(target);
  }
});

test("installed CLI completes an iteration and passes its CI gate", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ai-harness-cli-"));
  try {
    const installed = jsonOutput(runCli(sourceEntrypoint, sourceRoot, ["install", "--target", root, "--json"]));
    assert.ok(installed.operations.some((operation) => operation.relative === "AGENTS.md" && operation.action === "create"));
    const entrypoint = path.join(root, ".ai-harness", "bin", "harness.mjs");

    git(root, ["init"]);
    git(root, ["config", "user.email", "harness-test@example.invalid"]);
    git(root, ["config", "user.name", "Harness Test"]);
    runCli(entrypoint, root, ["init", "--mode", "existing", "--docs", "existing", "--json"]);
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "installed runtime"]);

    const doctor = jsonOutput(runCli(entrypoint, root, ["doctor", "--json"]));
    assert.equal(doctor.ok, true);
    assert.equal("fingerprints" in doctor.details.repository, false);

    const invalid = jsonOutput(runCli(entrypoint, root, [
      "start", "--id", "NEW-INVALID", "--type", "NEW_PROJECT", "--title", "missing architecture",
      "--input", "approved PRD", "--acceptance", "project boots",
      "--authorization-source", "test authorization", "--json",
    ], 1), "stderr");
    assert.equal(invalid.code, "ARCHITECTURE_SOURCE_REQUIRED");

    const id = "ITER-CLI";
    runCli(entrypoint, root, [
      "start", "--id", id, "--type", "ITERATION", "--title", "CLI workflow",
      "--input", "approved PRD", "--acceptance", "all gates pass",
      "--authorization", "autonomous", "--authorization-source", "test authorization",
      "--flag", "api", "--json",
    ]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "BASELINING", "--json"]);
    runCli(entrypoint, root, ["baseline", "--id", id, "--evidence", "clean Git baseline", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "SOLUTION_DESIGN", "--json"]);
    await writeFile(path.join(root, "solution.md"), "# Solution\n\nNo database changes.\n", "utf8");
    runCli(entrypoint, root, ["solution", "--id", id, "--document", "solution.md", "--evidence", "API flow designed", "--json"]);
    runCli(entrypoint, root, ["database", "--id", id, "--impact", "none", "--evidence", "no persistence changes", "--json"]);
    runCli(entrypoint, root, ["plan-init", "--id", id, "--mode", "single", "--rationale", "one bounded module", "--json"]);
    runCli(entrypoint, root, [
      "batch-add", "--id", id, "--batch", "R1", "--title", "CLI batch", "--risk", "medium", "--json",
    ]);
    runCli(entrypoint, root, [
      "task-add", "--id", id, "--task", "T1", "--title", "verify CLI", "--module", "runtime",
      "--writes", "solution.md", "--verify", "node --version", "--docs", "N/A: no user documentation change",
      "--batch", "R1", "--risk", "medium", "--owner", "test", "--json",
    ]);
    runCli(entrypoint, root, ["plan-approve", "--id", id, "--approval-ref", "test authorization", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "PLANNED", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "IMPLEMENTING", "--json"]);
    const prematureCommand = jsonOutput(runCli(entrypoint, root, [
      "run", "--id", id, "--task", "T1", "--json", "--", process.execPath, "--version",
    ], 1), "stderr");
    assert.equal(prematureCommand.code, "WRONG_TASK_STAGE");
    runCli(entrypoint, root, ["task-update", "--id", id, "--task", "T1", "--status", "IN_PROGRESS", "--json"]);
    const command = jsonOutput(runCli(entrypoint, root, ["run", "--id", id, "--task", "T1", "--json", "--", process.execPath, "--version"]));
    assert.equal(command.status, "pass");
    runCli(entrypoint, root, [
      "record", "--id", id, "--task", "T1", "--kind", "verification", "--status", "pass",
      "--evidence", `command ${command.id}`, "--json",
    ]);
    runCli(entrypoint, root, ["task-update", "--id", id, "--task", "T1", "--status", "IMPLEMENTED", "--json"]);
    runCli(entrypoint, root, ["task-update", "--id", id, "--task", "T1", "--status", "IN_REVIEW", "--json"]);
    runCli(entrypoint, root, [
      "record", "--id", id, "--task", "T1", "--kind", "review", "--status", "pass",
      "--evidence", "task diff reviewed", "--json",
    ]);
    runCli(entrypoint, root, ["task-update", "--id", id, "--task", "T1", "--status", "COMPLETED", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "VERIFYING", "--json"]);
    runCli(entrypoint, root, ["record", "--id", id, "--kind", "verification", "--status", "pass", "--evidence", "full verification passed", "--json"]);
    runCli(entrypoint, root, ["record", "--id", id, "--kind", "documentation", "--status", "not-applicable", "--evidence", "no documentation behavior changed", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "CODE_REVIEW", "--json"]);
    runCli(entrypoint, root, ["record", "--id", id, "--kind", "review", "--status", "pass", "--evidence", "final diff reviewed", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "READY_FOR_ACCEPTANCE", "--json"]);
    runCli(entrypoint, root, ["record", "--id", id, "--kind", "acceptance", "--status", "pass", "--evidence", "authorized acceptance", "--cleanup", "none=isolated fixture produced source and audit evidence only", "--json"]);
    runCli(entrypoint, root, ["transition", "--id", id, "--to", "DONE", "--json"]);

    const checked = jsonOutput(runCli(entrypoint, root, ["check", "--ci", "--json"]));
    assert.equal(checked.ok, true);
    assert.deepEqual(checked.errors, []);
  } finally {
    await cleanup(root);
  }
});

test("1124: invalid init options leave a first-time project untouched", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ai-harness-init-options-"));
  try {
    runCli(sourceEntrypoint, sourceRoot, ["install", "--target", root, "--json"]);
    const entry = path.join(root, ".ai-harness/bin/harness.mjs");
    for (const invalid of [["--dry-run"], ["--mod", "new"], ["--force=treu"], ["--mode", "existing"], ["--docs"], ["--force", "--force"], ["extra"], ["--"], ["--", "extra"]]) {
      const result = runCli(entry, root, ["init", "--mode", "new", "--docs", "default", "--json", ...invalid], 1);
      assert.ok(["UNKNOWN_OPTION", "INVALID_OPTION"].includes(jsonOutput(result, "stderr").code));
      assert.equal(await exists(path.join(root, ".ai-harness/project.json")), false);
      assert.equal(await exists(path.join(root, "docs")), false);
    }
  } finally { await cleanup(root); }
});

test("1124: concurrent installed CLI initializers leave the winner's exact metadata", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ai-harness-init-processes-"));
  try {
    runCli(sourceEntrypoint, sourceRoot, ["install", "--target", root]);
    const results = await Promise.allSettled(["existing", "new"].map(mode => promisify(execFile)(process.execPath,
      [".ai-harness/bin/harness.mjs", "init", "--mode", mode, "--docs", "existing", "--json"], { cwd: root, windowsHide: true, timeout: 30000 })));
    const winners = results.filter(result => result.status === "fulfilled");
    assert.equal(winners.length, 1);
    assert.equal(JSON.parse(results.find(result => result.status === "rejected").reason.stderr).code, "PROJECT_INITIALIZED");
    assert.deepEqual(JSON.parse(await readFile(path.join(root, ".ai-harness/project.json"))), JSON.parse(winners[0].value.stdout));
  } finally { await cleanup(root); }
});

test("read-only commands reject unknown options before doing work", async () => {
  const root = await createInstalledProject();
  try {
    const entry = path.join(root, ".ai-harness/bin/harness.mjs");
    for (const args of [
      ["doctor"],
      ["list"],
      ["version"],
      ["show", "--id", "MISSING"],
      ["guide", "--id", "MISSING"],
      ["lock-status", "--id", "MISSING"],
    ]) {
      const error = jsonOutput(runCli(entry, root, [...args, "--c1", "--json"], 1), "stderr");
      assert.equal(error.code, "UNKNOWN_OPTION", args[0]);
    }
  } finally { await cleanup(root); }
});

test("unknown commands keep their diagnostic even when the name is an Object property", () => {
  const result = runCli(sourceEntrypoint, sourceRoot, ["toString", "--json"], 1);
  assert.equal(jsonOutput(result, "stderr").code, "UNKNOWN_COMMAND");
});

test("option errors honor the same explicit JSON values as successful commands", () => {
  for (const option of ["--json=true", "--json=1"]) {
    const result = runCli(sourceEntrypoint, sourceRoot, ["version", "--c1", option], 1);
    assert.equal(jsonOutput(result, "stderr").code, "UNKNOWN_OPTION");
  }
  const disabled = runCli(sourceEntrypoint, sourceRoot, ["version", "--c1", "--json", "false"], 1);
  assert.match(disabled.stderr, /^UNKNOWN_OPTION:/);
});

test("a child command cannot select the error format of its parent", () => {
  const result = runCli(sourceEntrypoint, sourceRoot, ["run", "--check", "V1", "--", "node", "--json"], 1);
  assert.match(result.stderr, /^CONFLICTING_CHECK_SELECTION:/);
});
