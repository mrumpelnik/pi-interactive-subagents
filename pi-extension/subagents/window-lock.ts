import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

/** Reap a dead creator's lock without deleting a live replacement. */
function reapStaleWindowLock(lockPath: string): boolean {
  let pid: number;
  try {
    const owner = readFileSync(join(lockPath, "owner"), "utf8").trim();
    pid = Number.parseInt(owner.split("-", 1)[0] ?? "", 10);
  } catch {
    return false;
  }
  if (!Number.isFinite(pid) || pid <= 0 || processIsAlive(pid)) return false;

  const stalePath = `${lockPath}.stale-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    renameSync(lockPath, stalePath);
    let movedPid = 0;
    try {
      const movedOwner = readFileSync(join(stalePath, "owner"), "utf8").trim();
      movedPid = Number.parseInt(movedOwner.split("-", 1)[0] ?? "", 10);
    } catch {}
    if (movedPid <= 0 || processIsAlive(movedPid)) {
      try { renameSync(stalePath, lockPath); } catch {}
      return false;
    }
    rmSync(stalePath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** Serialize workspace creation and cleanup across sibling and nested Pi processes. */
export function withWindowLock<T>(lockPath: string, operation: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  const lockOwner = `${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
  const started = Date.now();
  for (;;) {
    let acquired = false;
    try {
      mkdirSync(lockPath);
      acquired = true;
      writeFileSync(join(lockPath, "owner"), `${lockOwner}\n`, { flag: "wx" });
      break;
    } catch (error: any) {
      if (acquired) {
        rmSync(lockPath, { recursive: true, force: true });
        throw error;
      }
      if (error?.code !== "EEXIST") throw error;
      if (reapStaleWindowLock(lockPath)) continue;
      if (Date.now() - started >= 10_000) {
        throw new Error("Timed out waiting for the pi-agents window lock");
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }

  try {
    return operation();
  } finally {
    try {
      if (readFileSync(join(lockPath, "owner"), "utf8").trim() === lockOwner) {
        rmSync(lockPath, { recursive: true, force: true });
      }
    } catch {}
  }
}
