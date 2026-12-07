import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { captureNativeCompletedTurn } from "../src/orchestrator/integrations/codex/primary-diagnostic.ts";
import { transcriptHasCompletedTurn } from "../src/orchestrator/runtime/codex-terminal.ts";

process.umask(0o077);
const app = resolve(import.meta.dirname, "..");
const home = mkdtempSync(resolve(tmpdir(), "kurami-native-completion-"));
const codexHome = resolve(home, "codex");
const worktree = "/tmp/native-completion/worktree";
const thread = "native-thread";
const turn = "native-turn";
const rollout = resolve(codexHome, "sessions/rollout.jsonl");
const pane = resolve(home, "pane.txt");
const calls = resolve(home, "calls.txt");
const count = resolve(home, "captures.txt");
const alive = resolve(home, "alive");
const observed = readFileSync(resolve(app, "tests/fixtures/codex-pf80-no-timing.txt"), "utf8");
const meta = { type: "session_meta", payload: { id: thread, cwd: worktree } };
const event = (type: string, turnId = turn, extra = {}) => ({ type: "event_msg", payload: { type, turn_id: turnId, ...extra } });
const records = [meta, event("task_started"), { type: "turn_context", payload: { turn_id: turn, cwd: worktree } }, event("task_complete")];
const save = (rows: unknown[]) => writeFileSync(rollout, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
const paneProcess = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
let primaryPaneProcess: ReturnType<typeof spawn> | undefined;
let db: DatabaseSync | undefined;
try {
  mkdirSync(resolve(codexHome, "sessions"), { recursive: true });
  const nativeDb = new DatabaseSync(resolve(codexHome, "state_5.sqlite"));
  nativeDb.exec("CREATE TABLE threads(id TEXT, rollout_path TEXT)");
  nativeDb.prepare("INSERT INTO threads VALUES(?,?)").run(thread, rollout);
  nativeDb.close();
  save(records);
  const receipt = () => captureNativeCompletedTurn(thread, worktree, codexHome);
  assert(receipt(), "Matched native task rejected");
  assert(!transcriptHasCompletedTurn(observed), "Timing-free pane alone must not become completion proof");
  assert.equal(captureNativeCompletedTurn("wrong-thread", worktree, codexHome), null);
  assert.equal(captureNativeCompletedTurn(thread, "/wrong/worktree", codexHome), null);
  const negatives = [
    [meta, event("task_complete")], // no matching task start
    [meta, event("task_started"), event("task_complete", "wrong-turn")],
    [meta, event("task_started"), event("task_complete", turn, { thread_id: "wrong-thread" })],
    [meta, event("task_started", "new-turn"), event("task_complete")],
    [...records, event("task_started", "new-turn")],
    [...records, event("turn_aborted")],
    [...records, { type: "response_item", payload: { role: "user" } }],
    [meta, event("task_started"), event("task_complete", turn, { error: { message: "failed" } })],
    [{ ...meta, payload: { ...meta.payload, id: "wrong-thread" } }, ...records.slice(1)],
    [{ ...meta, payload: { ...meta.payload, cwd: "/wrong/worktree" } }, ...records.slice(1)],
    [meta, event("task_started"), { type: "turn_context", payload: { turn_id: "wrong-turn", cwd: worktree } }, event("task_complete")],
    [...records, { type: "event_msg", payload: { type: "task_started" } }],
  ];
  for (const [index, rows] of negatives.entries()) {
    save(rows);
    assert.equal(receipt(), null, `Unsafe native evidence accepted: ${index}`);
  }
  // The newer start is outside the old reader's tail window. A full lifecycle
  // scan must not pair the final stale completion with the original start.
  save([meta, event("task_started"), event("task_started", "new-turn"),
    { type: "response_item", payload: { text: "x".repeat(300_000) } }, event("task_complete")]);
  assert.equal(receipt(), null, "Newer task start outside the tail was missed");
  save(records);
  const first = receipt();
  save([meta, event("task_started", "next-turn"), event("task_complete", "next-turn")]);
  assert.notEqual(receipt(), first, "Different completed turn reused a receipt");
  save(records);

  mkdirSync(resolve(home, "config"));
  mkdirSync(resolve(home, "bin"));
  for (const name of ["orchestrator", "projects"]) copyFileSync(resolve(app, `deploy/config/${name}.yaml`), resolve(home, `config/${name}.yaml`));
  writeFileSync(resolve(home, "bin/tmux"), `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$NATIVE_CALLS"
case "$1" in
has-session) test -f "$NATIVE_ALIVE" ;;
display-message)
  cwd='${worktree}'; pid="$NATIVE_PANE_PID"; cmd=codex
  n=0; test ! -f "$NATIVE_COUNT" || n=$(cat "$NATIVE_COUNT")
  case "\${NATIVE_CHANGE:-}" in
    wrong-pane) cwd=/wrong/worktree ;;
    wrong-command) cmd=bash ;;
    pane-changed) if test "$n" -ge 2; then pid=999999; fi ;;
  esac
  printf '%s\\t%s\\t%s\\t%s\\n' '%1' "$pid" "$cmd" "$cwd" ;;
capture-pane)
  n=0; test ! -f "$NATIVE_COUNT" || n=$(cat "$NATIVE_COUNT")
  n=$((n+1)); printf '%s' "$n" > "$NATIVE_COUNT"
  if test "$n" -ge 2; then
    case "\${NATIVE_CHANGE:-}" in
      busy) printf '%s\n' 'Working (2s • esc to interrupt)'; exit 0 ;;
      approval) printf '%s\n' 'Would you like to run this command?'; exit 0 ;;
      text) printf '%s\n' 'changed report' ;;
      bytes) printf '\\n' >> "$NATIVE_ROLLOUT" ;;
      third-rollout) if test "$n" -ge 3; then printf '%s\n' '{"type":"event_msg","payload":{"type":"task_started","turn_id":"new-turn"}}' >> "$NATIVE_ROLLOUT"; fi ;;
      rollout) printf '%s\n' '{"type":"event_msg","payload":{"type":"task_started","turn_id":"new-turn"}}' >> "$NATIVE_ROLLOUT" ;;
      completed) printf '%s\n' '{"type":"event_msg","payload":{"type":"task_started","turn_id":"new-turn"}}' '{"type":"event_msg","payload":{"type":"task_complete","turn_id":"new-turn"}}' >> "$NATIVE_ROLLOUT" ;;
    esac
  fi
  cat "$NATIVE_PANE" ;;
list-panes) printf '%s\\n' "$NATIVE_PANE_PID" ;;
send-keys) case "$*" in *C-d*) rm -f "$NATIVE_ALIVE" ;; esac ;;
kill-session) rm -f "$NATIVE_ALIVE" ;;
*) exit 64 ;;
esac
`, { mode: 0o700 });
  const env = { ...process.env, KURAMI_HOME: home, CODEX_HOME: codexHome,
    ORCHESTRATOR_MIGRATIONS_DIR: resolve(app, "migrations"), PATH: `${resolve(home, "bin")}${delimiter}${process.env.PATH ?? ""}`,
    NATIVE_CALLS: calls, NATIVE_ALIVE: alive, NATIVE_COUNT: count, NATIVE_PANE: pane, NATIVE_ROLLOUT: rollout,
    NATIVE_PANE_PID: String(paneProcess.pid) };
  execFileSync(process.execPath, [resolve(app, "src/orchestrator/state/init-run-store.ts")], { env, stdio: "pipe" });
  db = new DatabaseSync(resolve(home, "state/orchestrator.db"));
  db.exec(`INSERT INTO project_events(event_id,observed_at,project,item_id,content_id,content_type,repository,issue_number,title,url,from_status,to_status,payload_json,processing_state)
    VALUES('event','2026-12-07T00:00:00Z','tailortales','item','content','Issue','Shagon1k/TailorTales',80,'Native completion','https://example.invalid/80','In progress','Human Review','{}','processed');
    INSERT INTO runs(run_id,trigger_event_id,project,item_id,content_id,repository,issue_number,interaction_policy,state,owner_state,execution_mode)
    VALUES('run','event','tailortales','item','content','Shagon1k/TailorTales',80,'autonomous','parked_review','cli','live');`);
  db.prepare(`INSERT INTO run_resources(run_id,resource_state,worktree_path,branch_name,codex_thread_id,tmux_session_name)
    VALUES('run','provisioned',?,'TT-80_native',?,'cx-tt-80-native')`).run(worktree, thread);
  db.exec(`INSERT INTO run_control_requests(request_id,run_id,action,request_state,requested_via,idempotency_key)
    VALUES('request','run','take_control','applied','cli','request');
    INSERT INTO run_autonomous_successions(succession_id,run_id,request_id,succession_number,succession_state,predecessor_thread_id,successor_thread_id,worktree_path,branch_name,source_head_sha,tmux_session_name,handoff_context_json)
    VALUES('succession','run','request',1,'running','predecessor','native-thread','/tmp/native-completion/worktree','TT-80_native','abcdef1234','cx-tt-80-native','{}');`);
  const reset = (text = observed) => {
    writeFileSync(pane, text); writeFileSync(calls, ""); writeFileSync(alive, "alive");
    rmSync(count, { force: true }); save(records);
  };
  const park = (apply: boolean, change = "") => spawnSync(process.execPath,
    [resolve(app, "src/orchestrator/projects/sessions/manager.ts"), "park", "--run-id", "run", ...(apply ? ["--apply"] : [])],
    { env: { ...env, NATIVE_CHANGE: change }, encoding: "utf8" });
  const retained = () => {
    assert.equal(db!.prepare("SELECT owner_state FROM runs WHERE run_id='run'").get()?.owner_state, "cli");
    assert.equal(db!.prepare("SELECT succession_state FROM run_autonomous_successions").get()?.succession_state, "running");
    assert.equal(db!.prepare("SELECT tmux_session_name FROM run_resources").get()?.tmux_session_name, "cx-tt-80-native");
    assert(!/^(send-keys|kill-session)\b/mu.test(readFileSync(calls, "utf8")), "Unsafe evidence caused input/signals");
  };
  reset();
  const dry = park(false);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).plan.terminalTurnCompleted, true);
  assert.equal(readFileSync(count, "utf8"), "2", "Dry run did not take two fresh captures");
  retained();
  for (const apply of [false, true]) for (const change of ["busy", "approval", "text", "bytes", "rollout", "completed", "pane-changed"]) {
    reset(); const result = park(apply, change);
    assert.notEqual(result.status, 0, `Changed ${change} evidence accepted (apply=${apply})`);
    assert.equal(readFileSync(count, "utf8"), "2"); retained();
  }
  for (const text of [observed + "\nWorking (2s • esc to interrupt)", observed + "\nWould you like to run this command?",
    observed + "\n› owner is typing", observed.replace("› Ask Codex to do anything", "› owner is typing")]) {
    reset(text); assert.notEqual(park(true).status, 0); retained();
  }
  for (const change of ["wrong-pane", "wrong-command"]) {
    reset(); assert.notEqual(park(true, change).status, 0); retained();
  }
  for (const rows of negatives) {
    reset(); save(rows); assert.notEqual(park(true).status, 0); retained();
  }
  reset();
  const applied = park(true);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(readFileSync(count, "utf8"), "2", "Successor park did not recapture before input");
  assert.equal(db.prepare("SELECT owner_state FROM runs WHERE run_id='run'").get()?.owner_state, "none");
  assert.equal(db.prepare("SELECT tmux_session_name FROM run_resources").get()?.tmux_session_name, null);
  assert.equal(db.prepare("SELECT succession_state FROM run_autonomous_successions").get()?.succession_state, "parked");
  assert.equal(db.prepare("SELECT reason FROM run_state_history ORDER BY sequence DESC LIMIT 1").get()?.reason, "codex_cli_park_completed");
  // The actual incident is a primary writer: exercise its extra transaction-
  // fenced recapture, not only the successor path above.
  primaryPaneProcess = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  env.NATIVE_PANE_PID = String(primaryPaneProcess.pid);
  db.exec("UPDATE runs SET owner_state='cli' WHERE run_id='run'; UPDATE run_resources SET tmux_session_name='cx-tt-80-native' WHERE run_id='run'");
  reset();
  const changedPrimary = park(true, "third-rollout");
  assert.notEqual(changedPrimary.status, 0, "Primary accepted changed evidence at the final fence");
  assert.equal(readFileSync(count, "utf8"), "3");
  assert.equal(db.prepare("SELECT owner_state FROM runs WHERE run_id='run'").get()?.owner_state, "cli");
  assert(!/^(send-keys|kill-session)\b/mu.test(readFileSync(calls, "utf8")), "Final-fence refusal sent input/signals");
  reset();
  const primaryApplied = park(true);
  assert.equal(primaryApplied.status, 0, primaryApplied.stderr);
  assert.equal(readFileSync(count, "utf8"), "3", "Primary did not perform its final guarded recapture");
  assert.equal(db.prepare("SELECT owner_state FROM runs WHERE run_id='run'").get()?.owner_state, "none");
  assert.equal(db.prepare("SELECT tmux_session_name FROM run_resources").get()?.tmux_session_name, null);
  console.log(JSON.stringify({ ok: true, pf80NoTiming: true, exactNativeTask: true, stableFreshCaptures: true, unsafeEvidenceRetained: true, parkedReviewSuccessorReleased: true, primaryFinalFenceVerified: true }));
} finally {
  primaryPaneProcess?.kill("SIGTERM");
  paneProcess.kill("SIGTERM");
  db?.close();
  rmSync(home, { recursive: true, force: true });
}
