import path from "node:path";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { compileChecks, isValidCheckTimeoutMs, verificationKey } from "./commands.mjs";
import { readJson, resolveProjectPath } from "./filesystem.mjs";
import { invariant } from "./errors.mjs";
import { sourceSnapshot, loadSnapshot } from "./snapshot.mjs";
import { isRunBackedStage, requiredVerificationStages } from "./constants.mjs";
import { assertEvidenceArtifacts } from "./artifacts.mjs";

export function checksFor(task) {
  return task.checks || compileChecks(task.verification);
}

export function acceptanceCoverage(item, plan) {
  const entries = item.input.acceptance.map((text, index) => ({ id: `A${index + 1}`, text, checks: [], deferredChecks: [] }));
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const mapped = new Set();
  for (const task of plan?.tasks || []) {
    for (const check of checksFor(task)) {
      for (const id of check.acceptance || []) {
        mapped.add(id);
        const entry = byId.get(id);
        if (!entry) continue;
        const source = { taskId: task.id, checkId: check.id };
        if (task.status === "DEFERRED") entry.deferredChecks.push({ ...source, approval: task.deferralApproval });
        else entry.checks.push(source);
      }
    }
  }
  return { mode: mapped.size ? "explicit" : "unspecified", entries,
    missing: mapped.size ? entries.filter(entry => !mapped.has(entry.id)).map(entry => entry.id) : [],
    deferred: entries.filter(entry => !entry.checks.length && entry.deferredChecks.length).map(entry => entry.id),
    invalid: [...mapped].filter(id => !byId.has(id)),
    note: "这是检查与验收的声明对应，不证明测试语义覆盖；仍需审查实际断言。" };
}

export function assertAcceptanceCoverage(item, plan) {
  const coverage = acceptanceCoverage(item, plan);
  invariant(!coverage.missing.length && !coverage.invalid.length, "ACCEPTANCE_MAPPING_INCOMPLETE", "启用验收映射后必须覆盖所有验收项，且不能引用不存在的编号。", coverage);
}

export function planDigest(item, plan) {
  const definition = {
    id: item.id, type: item.type, revision: item.revision || 1, flags: item.flags,
    acceptance: item.input.acceptance, authorization: item.authorization,
    mode: plan.mode,
    tasks: plan.tasks.map((task) => ({
      id: task.id, title: task.title, owner: task.owner, risk: task.risk,
      blockedBy: task.blockedBy, writeScopes: task.writeScopes, docsImpact: task.docsImpact,
      checks: checksFor(task), reviewBatch: task.reviewBatch,
    })),
    reviewBatches: plan.reviewBatches,
  };
  return createHash("sha256").update(JSON.stringify(definition)).digest("hex");
}

export async function readEvidence(root, id) {
  const config = await readJson(path.join(root, ".ai-harness/config.json"));
  const file = await resolveProjectPath(root, `${config.workItemsDirectory}/${id}/evidence.jsonl`);
  let raw;
  try { raw = await readFile(file, "utf8"); } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return raw.split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    let event;
    try { event = JSON.parse(line); } catch { invariant(false, "INVALID_EVIDENCE_JSONL", `证据第 ${index + 1} 行不是有效 JSON。`); }
    invariant(event.workItemId === id, "INVALID_EVIDENCE_OWNER", "证据归属与工作项不一致。" );
    return [event];
  });
}

function isCurrentCommand(event) {
  return event.kind === "command" && !event.command?.obsolete && event.command?.failureReason !== "work-changed";
}

// A launched command takes its position before executing, even if its result is appended last.
// Existing evidence has no launch checkpoint and keeps its original order.
export function commandsInStartOrder(events) {
  const starts = new Map(), ordered = [];
  for (const [index, event] of events.entries()) {
    if (event.kind === "checkpoint" && event.commandId) starts.set(event.commandId, { event, index });
    if (!isCurrentCommand(event)) continue;
    const start = starts.get(event.id);
    invariant(event.command?.startRef === start?.event.id && (!start || (start.event.workItemId === event.workItemId &&
      start.event.taskId === event.taskId && start.event.revision === event.revision && start.event.taskAttempt === event.taskAttempt)),
    "INVALID_COMMAND_START", "命令证据与启动记录不一致。");
    ordered.push({ index: start?.index ?? index, event });
  }
  return ordered.sort((a, b) => a.index - b.index).map(entry => entry.event);
}

// A taskless final check applies across tasks. Task-bound checks apply only to their attempt.
export function laterMatchingCommands(events, event) {
  const commands = commandsInStartOrder(events);
  const index = commands.findIndex(candidate => candidate.id === event.id);
  if (index < 0) return [];
  return commands.slice(index + 1).filter(later => (later.revision || 1) === (event.revision || 1) &&
    later.command.planDigest === event.command.planDigest && (!later.taskId || (later.taskId === event.taskId &&
      (later.taskAttempt || 1) === (event.taskAttempt || 1))) && commandEvidenceKey(later.command) === commandEvidenceKey(event.command));
}

export function commandEvidenceKey(command) {
  invariant(command.checkTimeoutMs === undefined || (isValidCheckTimeoutMs(command.checkTimeoutMs) && command.timeoutMs === command.checkTimeoutMs),
    "INVALID_COMMAND_TIMEOUT_EVIDENCE", "命令实际超时预算必须与合法的计划预算一致。" );
  return verificationKey(command.executable, command.args, command.checkTimeoutMs);
}

export function matchingChecks(plan, taskId, command, args, checkTimeoutMs) {
  const key = verificationKey(command, args, checkTimeoutMs);
  return plan.tasks.filter((task) => (!taskId || task.id === taskId) && task.status !== "DEFERRED")
    .flatMap((task) => checksFor(task).filter((check) => verificationKey(check.command, check.args, check.timeoutMs) === key).map((check) => ({ taskId: task.id, checkId: check.id })));
}

export function hasFailedReview(events, item, task = null) {
  return events.some((event) => event.kind === "review" && event.status === "fail" &&
    (event.revision || 1) === (item.revision || 1) && (event.taskId ?? null) === (task?.id ?? null) &&
    (!task || (event.taskAttempt || 1) === (task.attempt || 1)));
}

export async function assertAnalysisCommandEvidence(root, item, commandId, { snapshot = null, events = null, config, readSnapshot = reference => loadSnapshot(root, reference) } = {}) {
  invariant(item.type === "ANALYSIS" && ["ANALYZING", "ANSWERED"].includes(item.status), "ANALYSIS_COMMAND_WRONG_STAGE", "分析命令证据只属于 ANALYZING 或 ANSWERED 工作项。" );
  const evidence = events || await readEvidence(root, item.id);
  const event = evidence.find(candidate => candidate.id === commandId);
  const command = event?.command;
  const reference = item.analysis.source || (item.baseline.repository?.source?.digest === command?.source?.digest ? item.baseline.repository.source : command?.source);
  const current = item.status === "ANSWERED" ? await readSnapshot(reference) : snapshot || await sourceSnapshot(root, config);
  const subsequentFailure = command && laterMatchingCommands(evidence, event).some(later => later.status !== "pass");
  invariant(event && isCurrentCommand(event) && event.workItemId === item.id && !event.taskId && event.status === "pass" &&
    (event.revision || 1) === (item.revision || 1) && command?.exitCode === 0 && command.failureReason === null &&
    command.policy?.decision === "allow" && command.policy?.rule === "analysis-read-only" && !command.timedOut && !command.spawnError && !command.signal &&
    command.source?.digest === current.digest && command.sourceAfter?.digest === current.digest && !subsequentFailure,
  "ANALYSIS_COMMAND_EVIDENCE_INVALID", "分析命令证据必须属于当前修订、通过 allow 策略、未改变源码且没有同命令的随后失败。" );
  await readSnapshot(command.source);
  await readSnapshot(command.sourceAfter);
  await assertEvidenceArtifacts(root, item.id, event, config);
  return event;
}

function stageIsCurrent(item, entry, current, digest, events) {
  const latest = events.findLast((event) => event.kind === "verification" && !event.taskId &&
    event.stage === entry?.stage && (event.revision || 1) === (item.revision || 1));
  return entry?.status === "pass" && entry.source?.digest === current.digest &&
    entry.revision === (item.revision || 1) && entry.planDigest === digest &&
    latest?.id === entry.evidence.at(-1) && latest.status === "pass" &&
    latest.source?.digest === current.digest && latest.planDigest === digest &&
    (!isRunBackedStage(entry.stage) || latest.commandRef === entry.command);
}

export function latestCommands(evidence, item, plan, taskId = null) {
  const latest = new Map();
  for (const event of commandsInStartOrder(evidence)) {
    if ((event.revision || 1) !== (item.revision || 1) || (taskId && event.taskId !== taskId)) continue;
    const task = plan?.tasks.find(candidate => candidate.id === event.taskId);
    if (task && (event.taskAttempt || 1) !== (task.attempt || 1)) continue;
    invariant(event.command && Array.isArray(event.command.args), "INVALID_COMMAND_EVIDENCE", "命令记录缺少参数。");
    const key = JSON.stringify([event.taskId, commandEvidenceKey(event.command)]);
    latest.delete(key);
    latest.set(key, event);
  }
  return [...latest.values()];
}

export async function verificationReport(root, item, plan, { taskId = null, snapshot = null, events = null } = {}) {
  const current = snapshot || await sourceSnapshot(root);
  const evidence = events || await readEvidence(root, item.id);
  const digest = planDigest(item, plan);
  const latest = latestCommands(evidence, item, plan, taskId);
  let failed = latest.filter((event) =>
    event.command.planDigest === digest &&
    (event.command.source?.digest === current.digest || event.command.sourceAfter?.digest === current.digest) &&
    event.status !== "pass");
  const successful = latest.filter((event) =>
    event.status === "pass" && event.command.exitCode === 0 && !event.command.timedOut && !event.command.spawnError && !event.command.signal &&
    event.command.planDigest === digest && event.command.source?.digest === current.digest && event.command.sourceAfter?.digest === current.digest);
  const required = plan.tasks.filter((task) => (!taskId || task.id === taskId) && task.status !== "DEFERRED")
    .flatMap((task) => checksFor(task).map((check) => ({ taskId: task.id, ...check })));
  const positions = new Map(latest.map((event, index) => [event.id, index]));
  failed = failed.filter((event) => !successful.some((later) => positions.get(later.id) > positions.get(event.id) &&
    commandEvidenceKey(later.command) === commandEvidenceKey(event.command) &&
    (!later.taskId || later.taskId === event.taskId)));
  const missing = required.filter((check) => !successful.some((event) =>
    commandEvidenceKey(event.command) === verificationKey(check.command, check.args, check.timeoutMs) &&
    (!event.taskId || event.taskId === check.taskId)));
  const missingStages = requiredVerificationStages(item).filter((name) =>
    !stageIsCurrent(item, item.verification.stages?.find((entry) => entry.stage === name), current, digest, evidence));
  const commands = successful.flatMap(event => {
    const checks = matchingChecks(plan, event.taskId, event.command.executable, event.command.args, event.command.checkTimeoutMs);
    return checks.length ? [{ id: event.id, taskId: event.taskId, checks, executable: event.command.executable, args: event.command.args,
      ...(event.command.checkTimeoutMs === undefined ? {} : { timeoutMs: event.command.checkTimeoutMs }) }] : [];
  });
  return { ok: required.length > 0 && missing.length === 0 && failed.length === 0, current, planDigest: digest, latest, successful, commands, missing, failed, missingStages };
}

export async function assertVerification(root, item, plan, options = {}) {
  assertAcceptanceCoverage(item, plan);
  const { events = null, readSnapshot = (reference) => loadSnapshot(root, reference) } = options;
  const evidence = events ?? await readEvidence(root, item.id);
  const report = await verificationReport(root, item, plan, { ...options, events: evidence });
  const taskIds = [...new Set([
    ...(options.taskId ? [options.taskId] : []),
    ...report.missing.map((check) => check.taskId),
    ...report.failed.map((event) => event.taskId),
  ].filter(Boolean))];
  const recoveryTask = taskIds.length === 1 ? plan.tasks.find((task) => task.id === taskIds[0]) : null;
  const canRun = recoveryTask && ((item.status === "IMPLEMENTING" && recoveryTask.status === "IN_PROGRESS") ||
    (item.status === "VERIFYING" && recoveryTask.status === "COMPLETED"));
  const next = canRun ? {
    executable: "node",
    args: [".ai-harness/bin/harness.mjs", "run", "--id", item.id, "--task", recoveryTask.id, "--all", "--json"],
  } : null;
  invariant(report.ok, "VERIFICATION_NOT_CURRENT", "计划中的验证尚未针对当前代码全部通过，或存在新的失败。", {
    missing: report.missing.map((check) => ({ taskId: check.taskId, checkId: check.id, command: check.command, args: check.args })),
    failed: report.failed.map((event) => event.id),
    ...(next ? { next } : {}),
  });
  for (const event of report.successful) {
    await readSnapshot(event.command.source);
    await readSnapshot(event.command.sourceAfter);
  }
  for (const event of evidence) {
    if ((event.revision || 1) === (item.revision || 1) && event.status === "pass") await assertEvidenceArtifacts(root, item.id, event, options.config);
  }
  return report;
}

export async function assertCommandEvidence(root, item, plan, commandId, options = {}) {
  const { readSnapshot = (reference) => loadSnapshot(root, reference) } = options;
  const events = options.events || await readEvidence(root, item.id);
  const current = options.snapshot || await sourceSnapshot(root);
  const event = events.find(candidate => candidate.id === commandId);
  const task = plan.tasks.find((candidate) => candidate.id === event?.taskId);
  const command = event?.command;
  const subsequentFailure = command && laterMatchingCommands(events, event).some(later => later.status !== "pass");
  const valid = event && isCurrentCommand(event) && event.status === "pass" && command.exitCode === 0 && !command.timedOut && !command.spawnError && !command.signal &&
    (event.revision || 1) === (item.revision || 1) && (!task || (event.taskAttempt || 1) === (task.attempt || 1)) &&
    (!options.taskId || event.taskId === options.taskId) && command.planDigest === planDigest(item, plan) &&
    command.source?.digest === current.digest && command.sourceAfter?.digest === current.digest && !subsequentFailure &&
    commandEvidenceKey(command) && matchingChecks(plan, event.taskId, command.executable, command.args, command.checkTimeoutMs).length > 0;
  if (!valid) {
    const taskId = options.taskId || event?.taskId || null;
    const report = await verificationReport(root, item, plan, { taskId, snapshot: current, events });
    invariant(false, "COMMAND_EVIDENCE_INVALID", "命令证据必须匹配计划验证、当前代码和计划版本，且没有随后失败。", {
      commandId,
      actualCommand: command ? { executable: command.executable, args: command.args } : null,
      matchingChecks: command ? matchingChecks(plan, event.taskId, command.executable, command.args, command.checkTimeoutMs) : [],
      expectedChecks: plan.tasks.filter(task => (!taskId || task.id === taskId) && task.status !== "DEFERRED")
        .flatMap(task => checksFor(task).map(check => ({ taskId: task.id, checkId: check.id, command: check.command, args: check.args,
          ...(check.timeoutMs === undefined ? {} : { timeoutMs: check.timeoutMs }) }))),
      availableCommands: report.commands,
    });
  }
  await readSnapshot(event.command.source);
  await readSnapshot(event.command.sourceAfter);
  await assertEvidenceArtifacts(root, item.id, event, options.config);
  return event;
}

export async function assertVerificationStages(root, item, plan, snapshot, { events = null, readSnapshot = (reference) => loadSnapshot(root, reference), config } = {}) {
  events ??= await readEvidence(root, item.id);
  const report = await verificationReport(root, item, plan, { snapshot, events });
  invariant(report.missingStages.length === 0, "STALE_VERIFICATION_STAGE", "验证阶段必须对应同一代码和计划版本。", { missing: report.missingStages });
  for (const stage of item.verification.stages || []) {
    if (!requiredVerificationStages(item).includes(stage.stage)) continue;
    await readSnapshot(stage.source);
    if (isRunBackedStage(stage.stage)) await assertCommandEvidence(root, item, plan, stage.command, { snapshot, events, readSnapshot, config });
  }
}

export function invalidateResults(item, plan, taskId = null) {
  item.verification = { status: "pending", evidence: [], stages: [] };
  item.review = { status: "pending", evidence: [], independent: false };
  item.acceptance = { status: "pending", evidence: [] };
  item.delivery = null;
  if (taskId) {
    const task = plan.tasks.find((candidate) => candidate.id === taskId);
    if (task?.status === "IN_PROGRESS") {
      task.verificationStatus = "pending";
      task.reviewStatus = "pending";
    }
  }
}
