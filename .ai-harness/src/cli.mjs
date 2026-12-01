import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { checkProject, doctorProject } from "./checker.mjs";
import { beginWorkItem, finishWorkItem } from "./compact.mjs";
import { getWorkGuide } from "./guide.mjs";
import { checksFor } from "./verification.mjs";
import { diagnoseLegacyScopes, loadBeginSpec } from "./input.mjs";
import { itemPolicyFiles, policyFilesFor } from "./policy-routing.mjs";
import { HarnessError, invariant } from "./errors.mjs";
import { runRecordedCommand } from "./evidence.mjs";
import { findProjectRoot, readJson } from "./filesystem.mjs";
import { installRuntime, initializeProject, uninstallRuntime } from "./installer.mjs";
import { classifyCommand } from "./policy.mjs";
import {
  addAnalysisConclusion,
  addReviewBatch,
  addTask,
  approvePlan,
  completeBaseline,
  completeSolution,
  editTask,
  createWorkItemState,
  initializePlan,
  listWorkItems,
  loadConfig,
  loadPlan,
  loadWorkItem,
  recordResult,
  reopenWorkItem,
  recoverWorkItemLock,
  workItemLockStatus,
  setDatabaseDecision,
  transitionWorkItem,
  updateTaskStatus,
} from "./workflow.mjs";

const modulePath = fileURLToPath(import.meta.url);
const sourceRoot = resolve(dirname(modulePath), "..", "..");

function addOption(options, key, value) {
  if (!(key in options)) options[key] = value;
  else if (Array.isArray(options[key])) options[key].push(value);
  else options[key] = [options[key], value];
}

export function parseArgs(argv) {
  const positional = [];
  const options = Object.create(null);
  let passthrough = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      passthrough = argv.slice(index + 1);
      break;
    }
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    if (equals > 2) {
      addOption(options, token.slice(2, equals), token.slice(equals + 1));
      continue;
    }
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      addOption(options, key, next);
      index += 1;
    } else addOption(options, key, true);
  }
  return { positional, options, passthrough, hasSeparator: argv.includes("--") };
}

function one(parsed, key, { required = false, defaultValue = null } = {}) {
  const values = many(parsed, key);
  invariant(values.length <= 1, "INVALID_OPTION", `--${key} 只能指定一次。`);
  const [selected] = values;
  if (required) invariant(selected !== undefined, "OPTION_REQUIRED", `缺少 --${key}。`);
  return selected ?? defaultValue;
}

function many(parsed, key) {
  const value = parsed.options[key];
  if (value === undefined) return [];
  const values = Array.isArray(value) ? value : [value];
  invariant(values.every(item => typeof item === "string" && item.trim()), "OPTION_REQUIRED", `--${key} 需要非空文本。`);
  return values;
}

function booleanFlagValue(value) {
  if (value === true || value === "true" || value === "1") return true;
  if (value === undefined || value === "false" || value === "0") return false;
  return null;
}

function flag(parsed, key) {
  const value = parsed.options[key];
  invariant(!Array.isArray(value), "INVALID_OPTION", `--${key} 只能指定一次。`);
  return booleanFlagValue(value) === true;
}

export function wantsJsonErrors(argv) {
  const { json } = parseArgs(argv).options;
  // Even a malformed --json must be able to report its own validation error as JSON.
  const values = Array.isArray(json) ? json : [json];
  return values.some(value => booleanFlagValue(value) !== false);
}

function validateOptions(parsed, command, valueOptions, flags) {
  for (const [option, value] of Object.entries(parsed.options)) {
    invariant(valueOptions.includes(option) || flags.includes(option), "UNKNOWN_OPTION", `${command} 不支持 --${option}。`);
    invariant(valueOptions.includes(option) ? typeof value === "string" && value.trim() : [true, "true", "false", "1", "0"].includes(value),
      "INVALID_OPTION", `${command} 的 --${option} 参数无效或重复。`);
  }
  invariant(parsed.positional.length === 1 && !parsed.hasSeparator, "INVALID_OPTION", `${command} 不接收额外参数。`);
}

const COMMAND_OPTION_NAMES = Object.freeze({
  help: ["help", "json"],
  "-h": ["json"],
  version: ["json"],
  install: ["target", "dry-run", "force", "json"],
  uninstall: ["target", "dry-run", "confirm", "json"],
  init: ["mode", "docs", "force", "json"],
  doctor: ["json"],
  check: ["base", "ci", "brief", "json"],
  list: ["json"],
  policies: ["id", "type", "flag", "database-impact", "json"],
  start: ["id", "type", "title", "input", "acceptance", "non-goal", "version", "authorization", "authorization-source", "flag", "architecture-source", "architecture-approval", "actual", "expected", "reproduction", "json"],
  begin: ["spec", "risk", "approach", "actual", "expected", "reproduction", "id", "type", "title", "input", "acceptance", "non-goal", "version", "authorization", "authorization-source", "flag", "architecture-source", "architecture-approval", "database-evidence", "writes", "verify", "docs", "json"],
  finish: ["id", "command", "verification", "review", "documentation", "acceptance", "cleanup", "stage-evidence", "stage-command", "help", "json"],
  show: ["id", "json"],
  guide: ["id", "task", "context", "context-since", "brief", "json"],
  "lock-status": ["id", "json"],
  "lock-recover": ["id", "token", "reason", "json"],
  reopen: ["id", "reason", "approval-ref", "json"],
  replan: ["id", "reason", "approval-ref", "json"],
  baseline: ["id", "evidence", "document", "json"],
  solution: ["id", "document", "evidence", "json"],
  database: ["id", "impact", "document", "evidence", "complete", "json"],
  "plan-init": ["id", "mode", "rationale", "json"],
  "batch-add": ["id", "batch", "title", "risk", "independent-required", "json"],
  "task-add": ["id", "task", "title", "module", "blocked-by", "writes", "verify", "docs", "batch", "risk", "owner", "json"],
  "task-edit": ["id", "task", "title", "module", "batch", "risk", "owner", "writes", "verify", "docs", "blocked-by", "clear-blocked-by", "json"],
  "plan-approve": ["id", "approval-ref", "json"],
  "task-update": ["id", "task", "status", "reason", "approval-ref", "json"],
  record: ["id", "kind", "status", "evidence", "task", "independent", "stage", "command", "cleanup", "artifact", "artifact-source", "json"],
  "analysis-add": ["id", "status", "conclusion", "evidence", "command", "unknown", "json"],
  transition: ["id", "to", "reason", "json"],
  guard: ["json"],
  run: ["id", "task", "check", "all", "json"],
});

function validateCommandOptionNames(parsed, command) {
  if (!Object.hasOwn(COMMAND_OPTION_NAMES, command)) return;
  const allowed = COMMAND_OPTION_NAMES[command];
  for (const option of Object.keys(parsed.options)) {
    invariant(allowed.includes(option), "UNKNOWN_OPTION", `${command} 不支持 --${option}。`);
  }
}
function formatHuman(value) {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

function emit(io, parsed, value) {
  io.stdout(parsed.json ? JSON.stringify(value, null, 2) : formatHuman(value));
}

function helpText() {
  return `AI Harness Runtime

用法：node .ai-harness/bin/harness.mjs <command> [options]

项目：
  install       安装到 --target（已有规则无损合并，普通冲突默认失败）
  uninstall     从 --target 安全卸载（预检用 --dry-run，正式执行需 --confirm）
  init          初始化项目元数据：--mode new|existing --docs default|existing
  doctor        检查 runtime、适配器、Git 和项目初始化
  check         校验全部工作项与 Git 范围（CI 使用 --ci --base <COMMIT>，--brief 仅简化输出）
  policies      读取实际策略：--id ID；或 --type TYPE [--flag frontend ...] [--database-impact none|required|unknown]

工作项：
  begin         普通任务：一次建立基线、简短方案和单任务计划并开始实施
  finish        普通任务：引用成功命令和实际审查/验收结论完成工作项
  start         创建工作项
  show          显示 state 和 plan
  guide         只读任务引导：--id ID [--task T] [--context] [--context-since FILE] [--brief]
  lock-status   查看工作项锁所有者与是否失活：--id ID
  lock-recover  恢复确定失活的新格式锁：--id ID --token TOKEN --reason TEXT
  reopen        返工并失效旧验证：--id ID --reason TEXT [--approval-ref REF]
  replan        保存旧计划版本后重新计划：--id ID --reason TEXT [--approval-ref REF]
  baseline      记录 Git/文档基线
  solution      完成业务/领域/接口技术设计
  database      记录 none|required 数据库影响
  plan-init     初始化执行计划
  batch-add     增加 Review Batch
  task-add      增加任务
  task-edit     修改未批准的任务定义（已批准任务需先 replan，清空依赖用 --clear-blocked-by）
  plan-approve  批准计划
  task-update   推进任务状态
  record        记录验证、审查、验收、文档或分析结果（流水线用 --stage；reproduction/regression 用 --command 引用 run 证据）
  analysis-add  增加带状态的分析结论（可用 --command 引用 ANALYSIS run）
  transition    推进工作项状态

命令：
  guard -- <command...>          只判定 allow/ask/deny
  run --id ID [--task T] -- ...  仅执行 allow 命令并记录证据；ANALYZING 不带 task
  run --id ID [--task T] --all  顺序执行已声明检查；唯一可执行任务可省略 --task

普通任务：
  begin --spec task.json [--risk low|medium --approach TEXT] [--actual TEXT --expected TEXT --reproduction TEXT] [--json]
                                  项目内UTF-8 JSON；judgment 参数只填充空字段
  begin --id ID --type ITERATION|BUGFIX --title TITLE --input SOURCE --acceptance CONDITION
        --authorization-source SOURCE --risk low|medium --approach TEXT --database-evidence TEXT
        --writes PATH --verify COMMAND --docs PATH_OR_NA [--flag frontend]
  run --id ID --task T1 -- <COMMAND> [ARGS...]
  finish --id ID --command EVIDENCE_ID --verification TEXT --review TEXT --documentation TEXT --acceptance TEXT --cleanup KIND=TEXT
         [--stage-evidence stage=TEXT] [--stage-command stage=EVIDENCE_ID]
  finish --help                  只显示 finish 参数，不读取工作项或写状态
  finish 可从合法中间状态继续；已通过且仍有效的结论无需重复提交，省略 --command 时匹配本项当前成功检查；不会自动执行未跑的测试
  check --ci --json
  begin 默认为 autonomous；授权来源必须真实。BUGFIX 另需 --actual、--expected、--reproduction。
  BUGFIX 的 finish 另需必需阶段的 --stage-evidence，复现/回归另需 --stage-command；按原流水线顺序登记。
  复杂/高风险或需要逐步批准的工作仍使用 start 及细粒度命令。

record 可用 --artifact PATH（最多8项）及 --artifact-source TEXT 保存带哈希的产物副本。
单值参数只能指定一次。按子命令可重复传入 --input、--acceptance、--non-goal、--evidence、--blocked-by、--writes、--verify、--docs、--command、--artifact、--cleanup。`;
}

function finishHelpText() {
  return `AI Harness Runtime - finish

用法：node .ai-harness/bin/harness.mjs finish --id ID [options]

完成普通单任务工作项的剩余验证、审查、文档与验收门禁。命令不会自动运行尚未执行的计划检查。

必需与常用参数：
  --id ID                 工作项 ID
  --command EVIDENCE_ID   当前任务成功命令证据，可重复；省略时只复用当前通过的计划检查
  --verification TEXT     实际验证结论
  --review TEXT           实际完整差异审查结论
  --documentation TEXT    文档同步结论，或 N/A: 理由
  --acceptance TEXT       按授权验收条件核实的结论
  --cleanup KIND=TEXT     可重复。none=核查依据，retained=保留理由，或 cleaned=归属及依赖核对 配合 released=释放证据
  --stage-evidence stage=TEXT   BUGFIX 等流水线阶段证据，可重复
  --stage-command stage=ID      reproduction/regression 等阶段命令证据，可重复
  --json                  输出 JSON

验证失效时，按错误 details.next 的 executable/args 参数数组重新执行计划检查；最后一次源码修改后再验证，验证通过后不要继续修改产品文件。`;
}

async function projectRoot() {
  return findProjectRoot(process.cwd());
}

export async function runCli(argv, io = { stdout: console.log, stderr: console.error }) {
  const parsed = parseArgs(argv);
  parsed.json = flag(parsed, "json"); // Validate the output option before a command can write.
  const command = parsed.positional[0] || "help";
  validateCommandOptionNames(parsed, command);
  if (command === "help") {
    emit(io, parsed, parsed.positional[1] === "finish" ? finishHelpText() : helpText());
    return 0;
  }
  if (["--help", "-h"].includes(command)) {
    emit(io, parsed, helpText());
    return 0;
  }
  if (command === "finish" && flag(parsed, "help")) {
    emit(io, parsed, finishHelpText());
    return 0;
  }
  if (command === "version") {
    const manifest = await readJson(resolve(sourceRoot, ".ai-harness/manifest.json"));
    emit(io, parsed, manifest.version);
    return 0;
  }
  if (command === "install") {
    validateOptions(parsed, command, ["target"], ["dry-run", "force", "json"]);
    const target = one(parsed, "target", { required: true });
    const result = await installRuntime(sourceRoot, resolve(target), {
      dryRun: flag(parsed, "dry-run"),
      force: flag(parsed, "force"),
    });
    emit(io, parsed, result);
    return 0;
  }
  if (command === "uninstall") {
    validateOptions(parsed, command, ["target"], ["dry-run", "confirm", "json"]);
    const target = one(parsed, "target", { required: true });
    const result = await uninstallRuntime(sourceRoot, resolve(target), {
      dryRun: flag(parsed, "dry-run"),
      confirm: flag(parsed, "confirm"),
    });
    emit(io, parsed, result);
    return 0;
  }

  const root = await projectRoot();
  if (command === "init") {
    validateOptions(parsed, command, ["mode", "docs"], ["force", "json"]);
    const result = await initializeProject(root, {
      mode: one(parsed, "mode", { required: true }),
      docsMode: one(parsed, "docs", { required: true }),
      force: flag(parsed, "force"),
    });
    emit(io, parsed, result);
    return 0;
  }
  if (command === "doctor") {
    const result = await doctorProject(root, { requireInitialized: true });
    emit(io, parsed, result);
    return result.ok ? 0 : 1;
  }
  if (command === "check") {
    validateOptions(parsed, command, ["base"], ["ci", "brief", "json"]);
    const ci = flag(parsed, "ci");
    const base = one(parsed, "base");
    invariant(base === null || (ci && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)), "INVALID_OPTION", "--base 需与 --ci 一起使用并提供完整提交标识。");
    const result = await checkProject(root, { ci, base });
    const details = result.details;
    emit(io, parsed, flag(parsed, "brief") ? { ...result, details: {
      workItemCount: details.workItems.length,
      changedFileCount: details.changedFiles.length,
      allowedScopeCount: details.allowedScopes.length,
      ...(base === null ? {} : { base, trivialDoc: details.trivialDoc }),
    } } : result);
    return result.ok ? 0 : 1;
  }
  if (command === "list") {
    emit(io, parsed, await listWorkItems(root));
    return 0;
  }
  if (command === "policies") {
    const index = await readJson(resolve(root, ".ai-harness/policies/index.json"));
    if (one(parsed, "id")) {
      invariant(!one(parsed, "type") && !one(parsed, "database-impact") && many(parsed, "flag").length === 0, "POLICY_OPTION_CONFLICT", "按 --id 读取时不能覆盖工作项的类型、标志或数据库判断。" );
      emit(io, parsed, itemPolicyFiles(index, await loadWorkItem(root, one(parsed, "id"))));
    } else emit(io, parsed, policyFilesFor(index, one(parsed, "type", { required: true }).toUpperCase(), many(parsed, "flag"), { databaseImpact: one(parsed, "database-impact", { defaultValue: "unknown" }) }));
    return 0;
  }
  if (command === "start" || command === "begin") {
    if (command === "begin" && one(parsed, "spec")) {
      invariant(Object.keys(parsed.options).every(key => ["spec", "risk", "approach", "actual", "expected", "reproduction", "json"].includes(key)) && parsed.positional.length === 1 && parsed.passthrough.length === 0, "SPEC_OPTION_CONFLICT", "--spec 只能填充空 judgment（risk/approach，BUGFIX另有actual/expected/reproduction）；其余完整定义请保留在 JSON。" );
      const judgments = {};
      for (const key of ["risk", "approach", "actual", "expected", "reproduction"]) if (parsed.options[key] !== undefined) judgments[key] = one(parsed, key, { required: true });
      emit(io, parsed, await beginWorkItem(root, await loadBeginSpec(root, one(parsed, "spec", { required: true }), judgments)));
      return 0;
    }
    const options = {
      id: one(parsed, "id", { required: true }),
      type: one(parsed, "type", { required: true }).toUpperCase(),
      title: one(parsed, "title", { required: true }),
      references: many(parsed, "input"),
      acceptance: many(parsed, "acceptance"),
      nonGoals: many(parsed, "non-goal"),
      version: one(parsed, "version"),
      authorizationMode: one(parsed, "authorization", { defaultValue: command === "begin" ? "autonomous" : "approval-required" }),
      authorizationSource: one(parsed, "authorization-source", { required: true }),
      flags: many(parsed, "flag"),
      architectureSource: one(parsed, "architecture-source"),
      architectureApproval: one(parsed, "architecture-approval"),
      bug: one(parsed, "actual") || one(parsed, "expected") || one(parsed, "reproduction")
        ? {
            actual: one(parsed, "actual", { required: true }),
            expected: one(parsed, "expected", { required: true }),
            reproduction: one(parsed, "reproduction", { required: true }),
          }
        : null,
    };
    if (command === "begin") await diagnoseLegacyScopes(root, many(parsed, "writes"));
    const item = command === "begin"
      ? await beginWorkItem(root, {
          ...options,
          risk: one(parsed, "risk", { required: true }),
          approach: one(parsed, "approach", { required: true }),
          databaseEvidence: one(parsed, "database-evidence", { required: true }),
          writeScopes: many(parsed, "writes"),
          verification: many(parsed, "verify"),
          docsImpact: many(parsed, "docs"),
        })
      : await createWorkItemState(root, options);
    emit(io, parsed, item);
    return 0;
  }
  if (command === "finish") {
    const result = await finishWorkItem(root, one(parsed, "id", { required: true }), {
      commandIds: many(parsed, "command"),
      verification: one(parsed, "verification"),
      review: one(parsed, "review"),
      documentation: one(parsed, "documentation"),
      acceptance: one(parsed, "acceptance"),
      cleanup: many(parsed, "cleanup"),
      stageEvidence: many(parsed, "stage-evidence"),
      stageCommands: many(parsed, "stage-command"),
    });
    emit(io, parsed, result);
    return 0;
  }
  if (command === "show") {
    const id = one(parsed, "id", { required: true });
    emit(io, parsed, {
      state: await loadWorkItem(root, id),
      plan: await loadPlan(root, id, { optional: true }),
    });
    return 0;
  }
  if (command === "guide") {
    emit(io, parsed, await getWorkGuide(root, one(parsed, "id", { required: true }), {
      taskId: one(parsed, "task"),
      includeContext: flag(parsed, "context"),
      contextSince: one(parsed, "context-since", { required: parsed.options["context-since"] !== undefined }),
      brief: flag(parsed, "brief"),
    }));
    return 0;
  }
  if (command === "lock-status") {
    emit(io, parsed, await workItemLockStatus(root, one(parsed, "id", { required: true })));
    return 0;
  }
  if (command === "lock-recover") {
    const result = await recoverWorkItemLock(root, one(parsed, "id", { required: true }), {
      token: one(parsed, "token", { required: true }), reason: one(parsed, "reason", { required: true }),
    });
    emit(io, parsed, result);
    return result.ok ? 0 : 1;
  }
  if (command === "reopen" || command === "replan") {
    const id = one(parsed, "id", { required: true });
    const result = await reopenWorkItem(root, id, {
      reason: one(parsed, "reason", { required: true }), replan: command === "replan", approvalRef: one(parsed, "approval-ref"),
    });
    const guide = await getWorkGuide(root, id);
    emit(io, parsed, { ...result, tasks: guide.tasks, next: guide.next });
    return 0;
  }
  if (command === "baseline") {
    const result = await completeBaseline(root, one(parsed, "id", { required: true }), {
      evidence: many(parsed, "evidence"),
      document: one(parsed, "document"),
    });
    emit(io, parsed, result);
    return 0;
  }
  if (command === "solution") {
    const result = await completeSolution(root, one(parsed, "id", { required: true }), {
      document: one(parsed, "document", { required: true }),
      evidence: many(parsed, "evidence"),
    });
    emit(io, parsed, result);
    return 0;
  }
  if (command === "database") {
    const result = await setDatabaseDecision(root, one(parsed, "id", { required: true }), {
      impact: one(parsed, "impact", { required: true }),
      document: one(parsed, "document"),
      evidence: many(parsed, "evidence"),
      complete: flag(parsed, "complete"),
    });
    emit(io, parsed, result);
    return 0;
  }
  if (command === "plan-init") {
    const result = await initializePlan(root, one(parsed, "id", { required: true }), {
      mode: one(parsed, "mode", { required: true }),
      rationale: one(parsed, "rationale", { required: true }),
    });
    emit(io, parsed, result);
    return 0;
  }
  if (command === "batch-add") {
    const result = await addReviewBatch(root, one(parsed, "id", { required: true }), {
      id: one(parsed, "batch", { required: true }),
      title: one(parsed, "title", { required: true }),
      risk: one(parsed, "risk", { required: true }),
      independentRequired: flag(parsed, "independent-required"),
    });
    emit(io, parsed, result);
    return 0;
  }
  if (command === "task-add") {
    const result = await addTask(root, one(parsed, "id", { required: true }), {
      id: one(parsed, "task", { required: true }),
      title: one(parsed, "title", { required: true }),
      module: one(parsed, "module", { required: true }),
      blockedBy: many(parsed, "blocked-by"),
      writeScopes: many(parsed, "writes"),
      verification: many(parsed, "verify"),
      docsImpact: many(parsed, "docs"),
      reviewBatch: one(parsed, "batch", { required: true }),
      risk: one(parsed, "risk", { required: true }),
      owner: one(parsed, "owner", { required: true }),
    });
    emit(io, parsed, result);
    return 0;
  }
  if (command === "task-edit") {
    const changes = {};
    for (const [option, property] of [["title", "title"], ["module", "module"], ["batch", "reviewBatch"], ["risk", "risk"], ["owner", "owner"]]) {
      if (parsed.options[option] !== undefined) changes[property] = one(parsed, option, { required: true });
    }
    for (const [option, property] of [["writes", "writeScopes"], ["verify", "verification"], ["docs", "docsImpact"], ["blocked-by", "blockedBy"]]) {
      if (parsed.options[option] !== undefined) changes[property] = many(parsed, option);
    }
    if (parsed.options["clear-blocked-by"] !== undefined) {
      const clear = parsed.options["clear-blocked-by"];
      invariant([true, "true", "false", "1", "0"].includes(clear) && changes.blockedBy === undefined,
        "INVALID_OPTION", "--clear-blocked-by 须为单个布尔开关，且不能与 --blocked-by 同时使用。");
      if (flag(parsed, "clear-blocked-by")) changes.blockedBy = [];
    }
    emit(io, parsed, await editTask(root, one(parsed, "id", { required: true }), one(parsed, "task", { required: true }), changes));
    return 0;
  }
  if (command === "plan-approve") {
    const result = await approvePlan(
      root,
      one(parsed, "id", { required: true }),
      one(parsed, "approval-ref", { required: true }),
    );
    emit(io, parsed, result);
    return 0;
  }
  if (command === "task-update") {
    const result = await updateTaskStatus(
      root,
      one(parsed, "id", { required: true }),
      one(parsed, "task", { required: true }),
      one(parsed, "status", { required: true }).toUpperCase(),
      {
        reason: one(parsed, "reason"),
        approvalRef: one(parsed, "approval-ref"),
      },
    );
    emit(io, parsed, result);
    return 0;
  }
  if (command === "record") {
    const result = await recordResult(root, one(parsed, "id", { required: true }), {
      kind: one(parsed, "kind", { required: true }),
      status: one(parsed, "status", { required: true }),
      summary: one(parsed, "evidence", { required: true }),
      taskId: one(parsed, "task"),
      independent: flag(parsed, "independent"),
      stage: one(parsed, "stage"),
      commandRef: one(parsed, "command"),
      cleanup: many(parsed, "cleanup"),
      artifactPaths: many(parsed, "artifact"),
      artifactSource: one(parsed, "artifact-source"),
    });
    emit(io, parsed, result);
    return 0;
  }
  if (command === "analysis-add") {
    const result = await addAnalysisConclusion(root, one(parsed, "id", { required: true }), {
      status: one(parsed, "status", { required: true }).toUpperCase(),
      text: one(parsed, "conclusion", { required: true }),
      evidence: many(parsed, "evidence"),
      commandRefs: many(parsed, "command"),
      unknown: one(parsed, "unknown"),
    });
    emit(io, parsed, result);
    return 0;
  }
  if (command === "transition") {
    const result = await transitionWorkItem(
      root,
      one(parsed, "id", { required: true }),
      one(parsed, "to", { required: true }).toUpperCase(),
      one(parsed, "reason"),
    );
    emit(io, parsed, result);
    return 0;
  }
  if (command === "guard") {
    invariant(parsed.passthrough.length > 0, "COMMAND_REQUIRED", "guard 需要在 -- 后提供命令。" );
    const config = await loadConfig(root);
    const result = classifyCommand(parsed.passthrough[0], parsed.passthrough.slice(1), config);
    emit(io, parsed, result);
    return result.decision === "allow" ? 0 : result.decision === "ask" ? 2 : 3;
  }
  if (command === "run") {
    invariant(!(parsed.options.check !== undefined && parsed.hasSeparator), "CONFLICTING_CHECK_SELECTION", "--check 不能与透传命令混用。");
    if (flag(parsed, "all")) {
      invariant(!one(parsed, "check") && !parsed.hasSeparator, "CONFLICTING_CHECK_SELECTION", "--all 不能与 --check 或透传命令混用。" );
      const id = one(parsed, "id", { required: true });
      const item = await loadWorkItem(root, id);
      const plan = await loadPlan(root, id);
      let taskId = one(parsed, "task");
      if (!taskId) {
        const executableStatus = item.status === "IMPLEMENTING" ? "IN_PROGRESS" : item.status === "VERIFYING" ? "COMPLETED" : null;
        const candidates = executableStatus ? plan.tasks.filter(task => task.status === executableStatus && task.status !== "DEFERRED") : [];
        invariant(candidates.length === 1, "TASK_SELECTION_REQUIRED", "--all 省略 --task 时必须恰好有一个可执行的非延期任务。", {
          workItemStatus: item.status,
          candidates: candidates.map(task => ({ id: task.id, status: task.status, owner: task.owner })),
          tasks: plan.tasks.filter(task => task.status !== "DEFERRED").map(task => ({ id: task.id, status: task.status, owner: task.owner })),
        });
        taskId = candidates[0].id;
      }
      const task = plan.tasks.find(entry => entry.id === taskId);
      invariant(task, "TASK_NOT_FOUND", `任务不存在：${taskId}`);
      const checks = checksFor(task), commands = [];
      invariant(checks.length > 0, "VERIFICATION_REQUIRED", "任务没有可执行的计划检查。" );
      let blockedCheck = null;
      for (const check of checks) {
        try {
          const event = await runRecordedCommand(root, { id, taskId, checkId: check.id });
          commands.push({ id: event.id, checkId: check.id, status: event.status, exitCode: event.command.exitCode, timeoutMs: event.command.timeoutMs,
            ...(event.command.checkTimeoutMs === undefined ? {} : { checkTimeoutMs: event.command.checkTimeoutMs }), stdout: event.command.stdout, stderr: event.command.stderr });
          if (event.status !== "pass") break;
        } catch (error) {
          blockedCheck = { checkId: check.id, code: error.code || "UNEXPECTED_ERROR", message: error.message };
          break;
        }
      }
      const passed = commands.length === checks.length && commands.every(entry => entry.status === "pass") && !blockedCheck;
      emit(io, parsed, { id, taskId, status: passed ? "pass" : "fail", commands, blockedCheck, notRun: checks.slice(commands.length).map(check => check.id) });
      return passed ? 0 : 1;
    }
    invariant(parsed.passthrough.length > 0 || one(parsed, "check"), "COMMAND_REQUIRED", "run 需要 --check 或在 -- 后提供命令。" );
    const result = await runRecordedCommand(root, {
      id: one(parsed, "id", { required: true }),
      taskId: one(parsed, "task"),
      command: parsed.passthrough[0],
      args: parsed.passthrough.slice(1),
      checkId: one(parsed, "check"),
    });
    emit(io, parsed, result);
    return result.status === "pass" ? 0 : result.command.exitCode || 1;
  }

  throw new HarnessError("UNKNOWN_COMMAND", `未知命令：${command}`);
}

export function renderError(error, json = false) {
  const payload = {
    ok: false,
    code: error.code || "UNEXPECTED_ERROR",
    message: error.message,
    details: error.details || null,
  };
  return json ? JSON.stringify(payload, null, 2) : `${payload.code}: ${payload.message}${payload.details ? `\n${JSON.stringify(payload.details, null, 2)}` : ""}`;
}
