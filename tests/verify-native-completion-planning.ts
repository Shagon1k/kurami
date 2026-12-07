import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse } from "yaml";
import type { OrchestratorConfig, ProjectsRegistry } from "../src/orchestrator/runtime/controller-types.ts";
import type { RuntimeBudgetPlan } from "../src/orchestrator/projects/sessions/runtime-budget.ts";

const app = resolve(import.meta.dirname, "..");
const home = mkdtempSync(resolve(tmpdir(), "kurami-native-planning-"));
const savedEnv = { ...process.env };
const codexHome = resolve(home, "codex");
const worktree = resolve(home, "worktree");
const thread = "native-planning-thread";
const rollout = resolve(codexHome, "sessions/rollout.jsonl");
const panePath = resolve(home, "pane.txt");
const idle = "Final report without a timing header.\n────────────────\n› Ask Codex to do anything\n────────────────\n  GPT status · ? for shortcuts\n";
const meta = { type: "session_meta", payload: { id: thread, cwd: worktree } };
const event = (type: string, turn = "turn-1") => ({ type: "event_msg", payload: { type, turn_id: turn } });
const complete = [meta, event("task_started"), event("task_complete")];
const save = (records: unknown[]) => writeFileSync(rollout, records.map(row => JSON.stringify(row)).join("\n") + "\n");
const plan: RuntimeBudgetPlan = {
  kind: "main_writer", id: "run", runId: "run", tmuxSessionName: "cx-native-planning",
  startedAt: "2026-12-07T00:00:00Z", timeoutMinutes: 240, elapsedMinutes: 241,
};
let database: DatabaseSync | undefined;
try {
  mkdirSync(resolve(codexHome, "sessions"), { recursive: true });
  mkdirSync(resolve(home, "bin"));
  const native = new DatabaseSync(resolve(codexHome, "state_5.sqlite"));
  native.exec("CREATE TABLE threads(id TEXT, rollout_path TEXT)");
  native.prepare("INSERT INTO threads VALUES(?,?)").run(thread, rollout);
  native.close();
  writeFileSync(resolve(home, "bin/tmux"), `#!/bin/sh
case "$1" in
capture-pane) cat "$PLANNING_PANE" ;;
has-session) exit 0 ;;
*) exit 64 ;;
esac
`, { mode: 0o700 });
  Object.assign(process.env, { KURAMI_HOME: home, CODEX_HOME: codexHome, KURAMI_TEST_STATUS: "0",
    ORCHESTRATOR_MIGRATIONS_DIR: resolve(app, "migrations"), PLANNING_PANE: panePath,
    PATH: `${resolve(home, "bin")}${delimiter}${process.env.PATH ?? ""}` });
  execFileSync(process.execPath, [resolve(app, "src/orchestrator/state/init-run-store.ts")], { env: process.env, stdio: "pipe" });
  database = new DatabaseSync(resolve(home, "state/orchestrator.db"));
  database.exec(`INSERT INTO project_events(event_id,observed_at,project,item_id,content_id,content_type,repository,issue_number,title,url,from_status,to_status,payload_json,processing_state)
    VALUES('event','2026-12-07T00:00:00Z','tailortales','item','content','Issue','Shagon1k/TailorTales',80,'Native completion','https://example.invalid/80','In progress','Human Review','{}','processed');
    INSERT INTO runs(run_id,trigger_event_id,project,item_id,content_id,repository,issue_number,interaction_policy,state,owner_state,execution_mode)
    VALUES('run','event','tailortales','item','content','Shagon1k/TailorTales',80,'autonomous','running','cli','live');`);
  database.prepare(`INSERT INTO run_resources(run_id,resource_state,worktree_path,branch_name,codex_thread_id,tmux_session_name)
    VALUES('run','provisioned',?,'TT-80_native',?,'cx-native-planning')`).run(worktree, thread);
  const { buildPlans } = await import("../src/orchestrator/runtime/controller.ts");
  const { shouldDeferCompletedMainWriter } = await import("../src/orchestrator/projects/sessions/runtime-budget.ts");
  const { nativeCliTurnCompleted } = await import("../src/orchestrator/runtime/native-cli-completion.ts");
  const registry = parse(readFileSync(resolve(app, "deploy/config/projects.yaml"), "utf8")) as ProjectsRegistry;
  const config = parse(readFileSync(resolve(app, "deploy/config/orchestrator.yaml"), "utf8")) as OrchestratorConfig;
  const check = (expected: boolean, label: string, pane = idle) => {
    writeFileSync(panePath, pane);
    assert.equal(shouldDeferCompletedMainWriter(plan, pane, database), expected, `Timeout: ${label}`);
    assert.equal(buildPlans(database!, registry, config).some(p => p.runId === "run" && p.action === "park"), expected, `Controller: ${label}`);
  };
  save(complete);
  check(true, "timing-free native completion");
  mkdirSync(resolve(home, "config"));
  writeFileSync(resolve(home, "config/orchestrator.yaml"), JSON.stringify({
    version: 1, mode: "live", limits: {
      main_writer_timeout_minutes: 240, technical_worker_timeout_minutes: 90,
    },
  }));
  database.exec(`INSERT INTO run_state_history(run_id,from_state,to_state,reason,occurred_at)
    VALUES('run','starting','running','codex_initial_turn_started',strftime('%Y-%m-%dT%H:%M:%fZ','now','-5 hours'))`);
  const applied = JSON.parse(execFileSync(process.execPath,
    [resolve(app, "src/orchestrator/projects/sessions/runtime-budget.ts"), "--apply"],
    { env: process.env, encoding: "utf8" }));
  assert.equal(applied.results[0]?.action, "completed_turn_deferred_to_controller",
    "The real timeout apply path must defer without stopping the completed writer");
  assert.deepEqual({ ...database.prepare("SELECT state,owner_state FROM runs WHERE run_id='run'").get() },
    { state: "running", owner_state: "cli" });
  assert.equal(shouldDeferCompletedMainWriter(plan, idle), false, "Native deferral requires live DB identity");
  for (const [label, pane] of [
    ["busy", idle + "Working (2s • esc to interrupt)"],
    ["approval", idle + "Would you like to run this command?"],
    ["typed input", idle.replace("› Ask Codex to do anything", "› owner is typing")],
    ["typed input after empty prompt", idle + "› owner is typing\n"],
    ["generic prompt", "Final report\n›\n"],
    ["no dividers", "Final report\n› Ask Codex to do anything\n"],
  ]) check(false, label!, pane);
  save([...complete, event("task_started", "new-turn")]);
  check(false, "newer task start");
  save([...complete, { type: "response_item", payload: { role: "user" } }]);
  check(false, "newer user input");
  save(complete);
  for (const [column, wrong, correct] of [
    ["codex_thread_id", "wrong-thread", thread],
    ["worktree_path", "/wrong/worktree", worktree],
    ["tmux_session_name", "cx-wrong-session", plan.tmuxSessionName],
  ]) {
    database.prepare(`UPDATE run_resources SET ${column}=? WHERE run_id='run'`).run(wrong!);
    if (column === "tmux_session_name") {
      assert.equal(shouldDeferCompletedMainWriter(plan, idle, database), false, "Stale plan/session binding");
      // A pane obtained for the wrong session cannot prove this run completed.
      assert.equal(nativeCliTurnCompleted(idle, "cx-wrong-session", {
        tmux_session_name: plan.tmuxSessionName, codex_thread_id: thread, worktree_path: worktree,
      }), false);
    } else check(false, `wrong ${column}`);
    database.prepare(`UPDATE run_resources SET ${column}=? WHERE run_id='run'`).run(correct!);
  }
  assert.equal(shouldDeferCompletedMainWriter({ ...plan, runId: "missing-run" }, idle, database), false);
  assert.equal(shouldDeferCompletedMainWriter({ ...plan, kind: "ci_repair" }, idle, database), false);
  assert.equal(shouldDeferCompletedMainWriter({ ...plan, kind: "review_fix" }, idle, database), false);
  assert.equal(shouldDeferCompletedMainWriter({ ...plan, kind: "ai_review" }, idle, database), false);
  database.exec(`UPDATE runs SET owner_state='remote' WHERE run_id='run'`);
  check(false, "remote owner");
  database.exec(`UPDATE runs SET owner_state='cli' WHERE run_id='run'`);
  // An in-flight protocol task must retain its protocol completion semantics.
  database.prepare(`INSERT INTO run_codex_tasks(task_id,run_id,kind,context_id,session_name,worktree_path,branch_name)
    VALUES('task','run','ci_repair','attempt','cx-native-planning',?,'TT-80_native')`).run(worktree);
  check(false, "protocol task without terminal receipt");
  database.exec("DELETE FROM run_codex_tasks WHERE task_id='task'");
  check(true, "valid completion remains eligible");
  console.log("Native completion planning and runtime-budget guards verified");
} finally {
  database?.close();
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  rmSync(home, { recursive: true, force: true });
}
