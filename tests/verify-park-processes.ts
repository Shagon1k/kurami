import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, unlinkSync, copyFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";


const home = mkdtempSync(join(tmpdir(), "kurami-park-tree-"));
process.env.KURAMI_HOME = home;
const bin = join(home, "bin"); mkdirSync(bin);
process.env.PATH = `${bin}:${process.env.PATH}`;
const { descendantProcesses, cleanupParkProcesses, loadParkProcesses, saveParkProcesses, hasPrimaryProcessProvenance, primaryEnvironmentMatches, captureParkProcesses } = await import("../src/orchestrator/projects/sessions/park-processes.ts");
const { leaveCliSession } = await import("../src/orchestrator/projects/sessions/session-stop.ts");
const { loadRun } = await import("../src/orchestrator/projects/sessions/session-shared.ts");
const { worktreeWriters, assertNoWorktreeWriter } = await import("../src/orchestrator/projects/sessions/recover-legacy-ci-timeout.ts");
const trees: ReturnType<typeof spawn>[] = [];
const captured: ReturnType<typeof descendantProcesses>[] = [];
const delay = () => new Promise(resolve => setTimeout(resolve, 25));
writeFileSync(join(home, "server.mjs"), `import {createServer} from 'node:net';import {writeFileSync,existsSync} from 'node:fs';
process.on('SIGTERM',()=>{if(!existsSync(process.argv[2]+'.block'))process.exit(0);});
const server=createServer();server.listen(0,'127.0.0.1',()=>writeFileSync(process.argv[2],JSON.stringify({pid:process.pid,port:server.address().port})));`);
writeFileSync(join(home, "root.mjs"), `import {spawn} from 'node:child_process';
spawn('/bin/bash',['-c','"$1" "$2" "$3" & wait','fixture',process.execPath,process.argv[2],process.argv[3]],{stdio:'ignore'});setInterval(()=>{},1000);`);
writeFileSync(join(bin, "tmux"), `#!/bin/sh
case "$1" in
has-session) test -f "$PARK_ALIVE" ;;
capture-pane) if test "$PARK_APPROVAL" = 1; then printf '%s\n' 'Would you like to run this command?'; elif test "$PARK_BUSY" = 1; then printf '%s\n' 'Working (4m - esc to interrupt)'; else printf '%s\n' 'Worked for 50s • 09:50' '' '› Ask Codex to do anything'; fi ;;
list-panes) case "$*" in *pane_current_path*) printf '%s\\n' "\${PARK_COMPETING:-}" ;; *) printf '%s\\n' "$PARK_ROOT" ;; esac ;;
send-keys) case "$*" in *C-d*) kill -TERM "$PARK_ROOT"; /bin/rm -f "$PARK_ALIVE" ;; esac ;;
*) exit 64 ;;
esac\n`, { mode: 0o700 });

async function tree(name: string, stubborn = false) {
  const info = join(home, `${name}.json`);
  if (stubborn) writeFileSync(info + ".block", "1");
  const root = spawn(process.execPath, [join(home, "root.mjs"), join(home, "server.mjs"), info], { stdio: "ignore", cwd: home });
  trees.push(root);
  for (let i = 0; i < 120 && !existsSync(info); i++) await delay();
  assert.ok(existsSync(info), "real server became ready");
  const server = JSON.parse(readFileSync(info, "utf8")) as { pid: number; port: number };
  const processes = descendantProcesses([root.pid!]); captured.push(processes);
  assert.ok(processes.some(entry => entry.pid === server.pid));
  assert.ok(processes.length >= 3, "root -> bash -> actual listening node server");
  return { root, server, processes };
}
// This launcher exits BEFORE the park snapshot, unlike the ordinary pane tree.
// Real Codex uses argv[0]=codex-linux-sandbox with /proc/exe resolving to codex.
copyFileSync(process.execPath, join(bin, "codex"));
symlinkSync(join(bin, "codex"), join(bin, "codex-linux-sandbox"));
mkdirSync(join(bin,"wrong-exe"));
symlinkSync(process.execPath,join(bin,"wrong-exe/codex-linux-sandbox"));
writeFileSync(join(home,"duplicate.py"), `import ctypes, os, sys
args=[os.fsencode(x) for x in sys.argv[1:]]
env=[os.fsencode(k+'='+v) for k,v in os.environ.items()]+[b'CODEX_THREAD_ID=thread']
a=(ctypes.c_char_p*(len(args)+1))(*args,None)
e=(ctypes.c_char_p*(len(env)+1))(*env,None)
ctypes.CDLL(None,use_errno=True).execve(args[0],a,e)
raise OSError(ctypes.get_errno(),'execve failed')
`);
writeFileSync(join(home, "detach.mjs"), `import {spawn} from 'node:child_process';
const args=process.env.PARK_DUPLICATE==='1'?['python3',[process.env.PARK_DUP_SCRIPT,...process.argv.slice(2)]]:[process.argv[2],process.argv.slice(3)];
const child=spawn(args[0],args[1],{detached:true,stdio:'ignore'});child.unref();if(process.env.PARK_KEEP_PARENT==='1')setInterval(()=>{},1000);`);
writeFileSync(join(home,"sandbox.mjs"), `import {spawn} from 'node:child_process';import {writeFileSync} from 'node:fs';
writeFileSync(process.argv[2]+'.sandbox',String(process.pid));
spawn('/bin/bash',['-c','\"$1\" \"$2\" \"$3\" & wait','fixture',process.execPath,process.argv[3],process.argv[2]],{stdio:'ignore'});
if(process.env.PARK_LATE_INFO)process.on('SIGTERM',()=>{
  const late=spawn(process.env.PARK_NODE,[process.argv[3],process.env.PARK_LATE_INFO],{detached:true,stdio:'ignore'});
  late.unref();setTimeout(()=>process.exit(0),150);
});setInterval(()=>{},1000);`);
async function detached(name: string, overrides: NodeJS.ProcessEnv = {}, options: {exe?: string; cwd?: string; parent?: boolean; flag?: string} = {}) {
  const info = join(home, name + ".json");
  const launcher = spawn(process.execPath, [join(home,"detach.mjs"),options.exe ?? join(bin,"codex-linux-sandbox"),join(home,"sandbox.mjs"),info,join(home,"server.mjs"),options.flag ?? "--sandbox-policy"], {
    cwd:options.cwd ?? home,stdio:"ignore",env:{...process.env,PARK_KEEP_PARENT:options.parent ? "1" : "0",HERMES_RUN_ID:"r_fixture",HERMES_WORKTREE_PATH:home,CODEX_THREAD_ID:"thread",...overrides},
  });
  if (options.parent) trees.push(launcher);
  else await new Promise<void>(done => launcher.on("exit",()=>done()));
  for(let i=0;i<120 && !existsSync(info);i++) await delay();
  const server=JSON.parse(readFileSync(info,"utf8")) as {pid:number;port:number};
  const pid=Number(readFileSync(info+".sandbox","utf8"));
  const processes=descendantProcesses([pid]);
  captured.push(processes);
  assert.ok(processes.length >= 3 && processes.some(entry=>entry.pid===server.pid),"sandbox -> shell -> real listening helper");
  return {...server,helperPid:server.pid,pid,parentPid:options.parent ? launcher.pid : undefined};
}
const connects = (port: number) => import("node:net").then(({createConnection}) => new Promise((done,reject)=>{
  const socket=createConnection({host:"127.0.0.1",port});socket.on("connect",()=>{socket.destroy();done(true);});socket.on("error",reject);
}));
let database: DatabaseSync | undefined;
try {
  execFileSync("python3", [resolve(import.meta.dirname, "verify-park-pidfd.py")], { stdio: "inherit" });
  execFileSync(process.execPath, [resolve(import.meta.dirname, "../src/orchestrator/state/init-run-store.ts")], { env: { ...process.env, ORCHESTRATOR_MIGRATIONS_DIR: resolve(import.meta.dirname, "../migrations") }, stdio: "pipe" });
  database = new DatabaseSync(join(home, "state/orchestrator.db"));
  database.exec(`INSERT INTO project_events(event_id,observed_at,project,item_id,content_type,payload_json) VALUES('e','2026-10-12T00:00:00Z','fixture','item','Issue','{}');
    INSERT INTO runs(run_id,trigger_event_id,project,item_id,content_id,repository,issue_number,interaction_policy,state,owner_state,execution_mode) VALUES('r_fixture','e','fixture','item','content','Example/Fixture',1,'autonomous','running','cli','live');
    INSERT INTO run_resources(run_id,resource_state,worktree_path,branch_name,codex_thread_id,tmux_session_name) VALUES('r_fixture','provisioned','${home}','fixture','thread','cx-fixture');`);
  const unrelated = await tree("unrelated");
  const managed = await tree("managed");
  process.env.PARK_ROOT = String(managed.root.pid);
  process.env.PARK_ALIVE = join(home, "alive"); writeFileSync(process.env.PARK_ALIVE, "1");
  const orphan = await detached("pre-snapshot");
  const provenance = {runId:"r_fixture",worktreePath:home,threadId:"thread"};
  assert.ok(hasPrimaryProcessProvenance(orphan.pid,provenance), "all three exact inherited keys proven before cleanup");
  assert.ok(!descendantProcesses([managed.root.pid!]).some(entry=>entry.pid===orphan.pid), "already detached BEFORE snapshot");
  const protectedHelpers = [];
  for (const overrides of [{HERMES_RUN_ID:"other"},{HERMES_WORKTREE_PATH:home+"/other"},{CODEX_THREAD_ID:"other"},{HERMES_CODEX_TASK_ID:"active-protocol"},{CODEX_THREAD_ID:""},{PARK_DUPLICATE:"1",PARK_DUP_SCRIPT:join(home,"duplicate.py")}]) {
    const helper=await detached("negative-"+protectedHelpers.length,overrides);
    protectedHelpers.push(helper);
    assert.ok(!hasPrimaryProcessProvenance(helper.pid,provenance));
  }
  for (const options of [{exe:join(bin,"wrong-exe/codex-linux-sandbox")},{exe:process.execPath},{cwd:tmpdir()},{parent:true},{flag:"--not-sandbox"}])
    protectedHelpers.push(await detached("negative-"+protectedHelpers.length,{},options));
  const block = `HERMES_RUN_ID=r_fixture\0HERMES_WORKTREE_PATH=${home}\0CODEX_THREAD_ID=thread\0`;
  assert.ok(primaryEnvironmentMatches(block,provenance));
  for (const suffix of ["CODEX_THREAD_ID=thread\0", "CODEX_THREAD_ID=other\0", "HERMES_CODEX_TASK_ID=\0", "malformed\0"])
    assert.ok(!primaryEnvironmentMatches(block+suffix,provenance),"duplicate or malformed provenance fails closed");
  const ordinary = captureParkProcesses("cx-fixture");
  assert.ok(!ordinary.some(entry=>entry.pid===orphan.pid),"nonprimary capture preserves ordinary pane policy");
  const snapshot=captureParkProcesses("cx-fixture",provenance);
  assert.ok(snapshot.some(entry=>entry.pid===orphan.pid));
  assert.ok(snapshot.some(entry=>entry.pid===orphan.helperPid));
  assert.ok(worktreeWriters(home).includes(orphan.pid),"sandbox still classified as writer before cleanup");
  assert.throws(()=>assertNoWorktreeWriter(home),/live writer/);
  for(const helper of protectedHelpers) assert.ok(!snapshot.some(entry=>entry.pid===helper.pid || entry.pid===helper.helperPid),"neither unproven root nor env-only descendants may be adopted");
  process.env.PARK_BUSY = "1";
  await assert.rejects(leaveCliSession(database, loadRun(database, "r_fixture"), { version: 1, projects: {} }, true, "none"), /still active/);
  assert.ok(existsSync(process.env.PARK_ALIVE)); process.kill(managed.server.pid, 0);
  await connects(orphan.port);
  process.env.PARK_BUSY = "0";
  process.env.PARK_APPROVAL = "1";
  await assert.rejects(leaveCliSession(database,loadRun(database,"r_fixture"),{version:1,projects:{}},true,"none"),/waiting for approval/);
  delete process.env.PARK_APPROVAL;
  database.exec("UPDATE runs SET execution_mode='dry_run'");
  await assert.rejects(leaveCliSession(database,loadRun(database,"r_fixture"),{version:1,projects:{}},true,"none"),/execution_mode/);
  database.exec("UPDATE runs SET execution_mode='live'");
  await connects(orphan.port);
  await leaveCliSession(database, loadRun(database, "r_fixture"), { version: 1, projects: {} }, false, "none");
  process.kill(managed.server.pid, 0); assert.ok(existsSync(process.env.PARK_ALIVE), "dry run leaves tree untouched");
  await assert.rejects(leaveCliSession(database, loadRun(database, "r_fixture"), { version: 1, projects: {} }, true, "none"), /another writer/);
  for(const helper of protectedHelpers) await connects(helper.port);
  for(const helper of protectedHelpers) {
    await cleanupParkProcesses(descendantProcesses([helper.pid]));
    if (helper.parentPid) await cleanupParkProcesses(descendantProcesses([helper.parentPid]));
  }
  process.env.PARK_COMPETING = `cx-competing\t${home}`;
  await assert.rejects(leaveCliSession(database, loadRun(database, "r_fixture"), { version: 1, projects: {} }, true, "none"), /another supervisor/);
  delete process.env.PARK_COMPETING;
  const parking=leaveCliSession(database, loadRun(database, "r_fixture"), { version: 1, projects: {} }, true, "none");
  for(let i=0;i<120 && !database.isTransaction;i++) await delay();
  assert.ok(database.isTransaction,"admission fence held before signalling and release");
  const competitor=new DatabaseSync(join(home,"state/orchestrator.db"));
  try { assert.throws(()=>competitor.exec("BEGIN IMMEDIATE"),/locked/,"concurrent native admission cannot claim while parking"); }
  finally { competitor.close(); }
  await parking;
  await assert.rejects(connects(orphan.port), "pre-snapshot orphan listener is actually closed");
  assertNoWorktreeWriter(home);
  const parked = loadRun(database, "r_fixture");
  assert.equal(parked.owner_state, "none"); assert.equal(parked.tmux_session_name, null);
  // A zombie no longer runs or listens; the TCP port must actually be closed.
  await assert.rejects(import("node:net").then(({createConnection}) => new Promise((resolve, reject) => {
    const socket = createConnection({host:"127.0.0.1",port:managed.server.port});
    socket.on("connect",()=>{socket.destroy();resolve(true);}); socket.on("error",reject);
  })));
  process.kill(unrelated.server.pid, 0);

  const remoteOrphan = await detached("remote-orphan");
  const remote = await tree("remote");
  database.exec("UPDATE runs SET state='parked_review',owner_state='cli'; UPDATE run_resources SET tmux_session_name='cx-fixture'");
  process.env.PARK_ROOT = String(remote.root.pid); writeFileSync(process.env.PARK_ALIVE, "1");
  await leaveCliSession(database, loadRun(database, "r_fixture"), { version: 1, projects: {} }, true, "remote");
  process.kill(remote.server.pid, 0); assert.equal(loadRun(database, "r_fixture").owner_state, "remote");

  await connects(remoteOrphan.port);
  await cleanupParkProcesses(descendantProcesses([remoteOrphan.pid]));
  const stubborn = await tree("stubborn", true);
  database.exec("UPDATE runs SET state='running',owner_state='cli'; UPDATE run_resources SET tmux_session_name='cx-fixture'");
  process.env.PARK_ROOT = String(stubborn.root.pid); writeFileSync(process.env.PARK_ALIVE, "1");
  await assert.rejects(leaveCliSession(database, loadRun(database, "r_fixture"), { version: 1, projects: {} }, true, "none"), /survived SIGTERM/);
  assert.equal(loadRun(database, "r_fixture").owner_state, "cli", "cleanup failure does not release ownership");
  assert.equal(existsSync(process.env.PARK_ALIVE), false, "tmux exited before bounded cleanup failure");
  assert.ok(existsSync(join(home, "logs/session-handoffs/r_fixture.txt.processes.json")), "provenance survives retry after pane loss");
  await assert.rejects(leaveCliSession(database, loadRun(database, "r_fixture"), { version: 1, projects: {} }, true, "none"), /survived SIGTERM/);
  assert.equal(loadRun(database, "r_fixture").owner_state, "cli", "dead-tmux retry failure still retains ownership");
  assert.equal(loadRun(database, "r_fixture").tmux_session_name, "cx-fixture", "retry retains the saved session fence");
  unlinkSync(join(home, "stubborn.json.block"));
  await leaveCliSession(database, loadRun(database, "r_fixture"), { version: 1, projects: {} }, true, "none");
  assert.equal(loadRun(database, "r_fixture").owner_state, "none", "retry uses saved exact ancestry");
  assert.equal(existsSync(join(home, "logs/session-handoffs/r_fixture.txt.processes.json")), false);

  // Successor/technical-era TUI parking keeps ordinary pane ancestry only.
  for (const kind of ["previous", "protocol", "successor"]) {
    const helper=await detached("nonprimary-"+kind);
    const pane=await tree("nonprimary-pane-"+kind);
    database.exec(`UPDATE runs SET state='parked_review',owner_state='cli';
      UPDATE run_resources SET tmux_session_name='cx-fixture',previous_codex_thread_id=NULL`);
    if (kind === "previous") database.exec("UPDATE run_resources SET previous_codex_thread_id='primary-before-technical'");
    if (kind === "protocol") database.prepare(`INSERT INTO run_codex_tasks(task_id,run_id,kind,context_id,session_name,worktree_path,branch_name,thread_id,released_at)
      VALUES('technical','r_fixture','ci_repair','context','cx-fixture',?,'fixture','thread','2026-12-01T00:00:00Z')`).run(home);
    if (kind === "successor") {
      database.exec(`INSERT INTO run_control_requests(request_id,run_id,action,request_state,requested_via,idempotency_key)
        VALUES('successor','r_fixture','take_control','applied','cli','successor')`);
      database.prepare(`INSERT INTO run_autonomous_successions(succession_id,run_id,request_id,succession_number,succession_state,
        predecessor_thread_id,successor_thread_id,worktree_path,branch_name,source_head_sha,handoff_context_json)
        VALUES('successor','r_fixture','successor',1,'running','predecessor','thread',?,'fixture','abcdef0','{}')`).run(home);
    }
    process.env.PARK_ROOT=String(pane.root.pid);writeFileSync(process.env.PARK_ALIVE,"1");
    await leaveCliSession(database,loadRun(database,"r_fixture"),{version:1,projects:{}},true,"none");
    await connects(helper.port);
    await cleanupParkProcesses(descendantProcesses([helper.pid]));
    database.exec("DELETE FROM run_codex_tasks");
  }
  database.exec("UPDATE runs SET state='running',owner_state='cli'; UPDATE run_resources SET previous_codex_thread_id=NULL,tmux_session_name='cx-fixture'");
  const latePane=await tree("late-pane");
  const lateInfo=join(home,"late-child.json");
  const lateRoot=await detached("late-root",{PARK_LATE_INFO:lateInfo,PARK_NODE:process.execPath});
  process.env.PARK_ROOT=String(latePane.root.pid);writeFileSync(process.env.PARK_ALIVE,"1");
  await assert.rejects(leaveCliSession(database,loadRun(database,"r_fixture"),{version:1,projects:{}},true,"none"),/uncaptured primary helper/);
  assert.equal(loadRun(database,"r_fixture").owner_state,"cli","late helper cannot falsely release ownership");
  assert.equal(loadRun(database,"r_fixture").tmux_session_name,"cx-fixture");
  const lateChild=JSON.parse(readFileSync(lateInfo,"utf8")) as {pid:number;port:number};
  await connects(lateChild.port);
  const lateEvidence=descendantProcesses([lateChild.pid]);captured.push(lateEvidence);
  await cleanupParkProcesses(lateEvidence); // fixture-owned explicit cleanup, not automatic env-only adoption
  await leaveCliSession(database,loadRun(database,"r_fixture"),{version:1,projects:{}},true,"none");
  await assert.rejects(connects(lateRoot.port));

  const identity = { runId: "r_fixture", session: "cx-fixture", threadId: "thread", worktreePath: home };
  const receipt = join(home, "receipt.json"); saveParkProcesses(receipt, identity, unrelated.processes);
  for (const changed of [{ ...identity, runId: "other" }, { ...identity, session: "other" }, { ...identity, threadId: "other" }, { ...identity, worktreePath: home + "/other" }])
    assert.throws(() => loadParkProcesses(receipt, changed), /provenance changed/);
  const savedReceipt = JSON.parse(readFileSync(receipt, "utf8"));
  const {worktreePath: _oldMissingWorktree, ...oldReceipt} = savedReceipt;
  writeFileSync(receipt,JSON.stringify(oldReceipt));
  assert.throws(()=>loadParkProcesses(receipt,identity),/provenance changed/,"old receipts are not silently upgraded");
  writeFileSync(receipt, JSON.stringify({ ...savedReceipt, boot: "other-boot" }));
  assert.throws(() => loadParkProcesses(receipt, identity), /provenance changed/);
  saveParkProcesses(receipt, identity, unrelated.processes);
  const mismatch = unrelated.processes.map(entry => ({ ...entry, started: "0" }));
  assert.equal(await cleanupParkProcesses(mismatch), 0, "PID/start-time mismatch is not signalled");
  process.kill(unrelated.server.pid, 0);
  assert.equal(loadParkProcesses(receipt, identity).length, unrelated.processes.length);
  console.log(JSON.stringify({ok:true,parkProcesses:"pre-snapshot detached sandbox/listening-helper plus pane ancestry cleaned, exact run/worktree/thread and protocol negatives preserved, writer guard unchanged, unrelated same-cwd tree preserved, active/approval/dry-run/Remote/technical/successor preserved, late-child ownership retention and concurrent admission fence proven, receipt retry and PID reuse fenced"}));
} finally {
  database?.close();
  rmSync(join(home, "stubborn.json.block"), { force: true });
  for (const processes of captured) await cleanupParkProcesses(processes);
  for (const root of trees) root.kill("SIGTERM");
  rmSync(home, { recursive: true, force: true });
}
