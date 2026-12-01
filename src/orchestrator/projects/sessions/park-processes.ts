import { readFileSync, readdirSync, realpathSync, writeFileSync, unlinkSync } from "node:fs";
import { basename } from "node:path";
import { runFile } from "./session-shared.ts";

export type ParkProcess = { pid: number; parent: number; started: string; state: string };
type ParkIdentity = { runId: string; session: string; threadId: string; worktreePath: string };

export function saveParkProcesses(path: string, identity: ParkIdentity, processes: ParkProcess[]): void {
  writeFileSync(path, JSON.stringify({ ...identity, boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8"), processes }), { mode: 0o600 });
}

export function loadParkProcesses(path: string, identity: ParkIdentity): ParkProcess[] {
  let receipt;
  try { receipt = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Park refused: saved descendant evidence unavailable");
  }
  if (receipt.runId !== identity.runId || receipt.session !== identity.session || receipt.threadId !== identity.threadId ||
      receipt.worktreePath !== identity.worktreePath ||
      receipt.boot !== readFileSync("/proc/sys/kernel/random/boot_id", "utf8") || !Array.isArray(receipt.processes) ||
      receipt.processes.some((entry: ParkProcess) => !Number.isSafeInteger(entry.pid) || entry.pid <= 1 || entry.pid === process.pid || !/^\d+$/u.test(entry.started)))
    throw new Error("Park refused: saved descendant provenance changed");
  return receipt.processes;
}

export function clearParkProcesses(path: string): void {
  try { unlinkSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function processIdentity(pid: number): ParkProcess | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { pid, parent: Number(fields[1]), started: fields[19]!, state: fields[0]! };
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw new Error("Park refused: descendant process evidence unavailable");
  }
}

export type PrimaryProcessIdentity = { runId: string; worktreePath: string; threadId: string };

/** Reject ambiguous environment blocks, including duplicate equal values. */
export function primaryEnvironmentMatches(block: string, identity: PrimaryProcessIdentity): boolean {
  const env = new Map<string, string>();
  const entries = block.split("\0");
  if (entries.pop() !== "") return false;
  for (const entry of entries) {
    const equals = entry.indexOf("=");
    if (equals <= 0 || env.has(entry.slice(0, equals))) return false;
    env.set(entry.slice(0, equals), entry.slice(equals + 1));
  }
  return Boolean(identity.runId && identity.worktreePath && identity.threadId) &&
    env.get("HERMES_RUN_ID") === identity.runId &&
    env.get("HERMES_WORKTREE_PATH") === identity.worktreePath &&
    env.get("CODEX_THREAD_ID") === identity.threadId && !env.has("HERMES_CODEX_TASK_ID");
}

/** Provenance is necessary, never sufficient signal authority on its own. */
export function hasPrimaryProcessProvenance(pid: number, identity: PrimaryProcessIdentity): boolean {
  try { return primaryEnvironmentMatches(readFileSync(`/proc/${pid}/environ`, "utf8"), identity); }
  catch (error) {
    if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

function orphanSandboxProcesses(root: ParkProcess, identity: PrimaryProcessIdentity): ParkProcess[] {
  try {
    if (["Z", "X"].includes(root.state)) return [];
    const parent = processIdentity(root.parent);
    const adopted = root.parent === 1 || (parent &&
      realpathSync(`/proc/${parent.pid}/exe`) === "/usr/lib/systemd/systemd" &&
      readFileSync(`/proc/${parent.pid}/cmdline`, "utf8").split("\0").includes("--user") &&
      processIdentity(parent.pid)?.started === parent.started);
    if (!adopted) return [];
    const argv = readFileSync(`/proc/${root.pid}/cmdline`, "utf8").split("\0");
    // Codex also dispatches the sandbox through its multicall `codex` binary.
    if (!["codex", "codex-linux-sandbox"].includes(basename(realpathSync(`/proc/${root.pid}/exe`))) ||
        basename(argv[0] ?? "") !== "codex-linux-sandbox" ||
        !(argv.includes("--sandbox-policy") || argv.includes("--permission-profile")) ||
        realpathSync(identity.worktreePath) !== identity.worktreePath ||
        realpathSync(`/proc/${root.pid}/cwd`) !== identity.worktreePath ||
        !hasPrimaryProcessProvenance(root.pid, identity)) return [];
    const checked = processIdentity(root.pid);
    if (checked?.started !== root.started || checked.parent !== root.parent)
      throw new Error("Park refused: orphan sandbox identity changed during discovery");
    const descendants = descendantProcesses([root.pid]);
    const after = processIdentity(root.pid);
    if (after?.started !== root.started || after.parent !== root.parent)
      throw new Error("Park refused: orphan sandbox identity changed during capture");
    return descendants;
  } catch (error) {
    if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
}

/** Always preserve pane ancestry. Extra discovery is opt-in for a validated primary only. */
export function captureParkProcesses(session: string, identity?: PrimaryProcessIdentity): ParkProcess[] {
  const roots = runFile("tmux", ["list-panes", "-s", "-t", `=${session}`, "-F", "#{pane_pid}"])
    .split("\n").map(Number);
  if (!roots.length || roots.some(pid => !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid))
    throw new Error("Park refused: managed pane process identity unavailable");
  const processes = descendantProcesses(roots);
  // Never adopt individual env-only helpers. Only a proven abandoned sandbox's
  // captured ancestry can extend the ordinary pane receipt.
  if (identity) for (const value of readdirSync("/proc").filter(value => /^\d+$/u.test(value))) {
    const root = processIdentity(Number(value));
    if (!root || root.pid <= 1 || processes.some(entry => entry.pid === root.pid)) continue;
    for (const entry of orphanSandboxProcesses(root, identity)) {
      if (!processes.some(saved => saved.pid === entry.pid && saved.started === entry.started)) processes.push(entry);
    }
  }
  if (processes.some(entry => entry.pid === process.pid))
    throw new Error("Park refused: cleanup process is inside the managed pane");
  return processes;
}

/** Reconciliation is a refusal check, never authority to adopt or signal env-only processes. */
export function assertNoRemainingPrimaryHelpers(identity: PrimaryProcessIdentity): void {
  for (const value of readdirSync("/proc").filter(value => /^\d+$/u.test(value))) {
    const before = processIdentity(Number(value));
    if (!before || ["Z", "X"].includes(before.state)) continue;
    if (!hasPrimaryProcessProvenance(before.pid, identity)) continue;
    if (processIdentity(before.pid)?.started === before.started)
      throw new Error("Park refused: uncaptured primary helper remains; ownership retained for inspection");
  }
}

export function descendantProcesses(roots: number[]): ParkProcess[] {
  const processes = readdirSync("/proc").filter(value => /^\d+$/u.test(value))
    .map(value => processIdentity(Number(value))).filter((value): value is ParkProcess => value !== null);
  const owned = new Set(roots);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of processes) if (owned.has(entry.parent) && !owned.has(entry.pid)) {
      owned.add(entry.pid); changed = true;
    }
  }
  return processes.filter(entry => owned.has(entry.pid)).reverse();
}

function surviving(processes: ParkProcess[]): ParkProcess[] {
  return processes.filter(entry => {
    const current = processIdentity(entry.pid);
    return current?.started === entry.started && !["Z", "X"].includes(current.state);
  });
}

/** Only after completion validation and tmux exit; PID reuse is never signalled. */
export async function cleanupParkProcesses(processes: ParkProcess[]): Promise<number> {
  const remaining = surviving(processes);
  if (remaining.length) {
    try {
      runFile("python3", [`${import.meta.dirname}/park-processes.py`, JSON.stringify(remaining)]);
    } catch (error) {
      // Missing Python/pidfd support or permission errors must retain ownership;
      // a numeric-PID fallback would reintroduce the identity race.
      throw new Error("Park refused: identity-bound descendant termination failed (Python 3.9+ and Linux pidfd required)", { cause: error });
    }
  }
  for (let attempt = 0; attempt < 40; attempt++) {
    if (!surviving(processes).length) return remaining.length;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Park refused: managed descendants survived SIGTERM; ownership retained");
}
