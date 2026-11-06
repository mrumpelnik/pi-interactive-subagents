import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withWindowLock } from "../pi-extension/subagents/window-lock.ts";

function inDirectory(run: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "pi-window-lock-test-"));
  try { run(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
}

describe("shared window claim lock", () => {
  it("releases the claim even if workspace creation fails", () => {
    inDirectory(directory => {
      const path = join(directory, "lock");
      assert.throws(() => withWindowLock(path, () => { throw new Error("creation failed"); }), /creation failed/);
      assert.equal(existsSync(path), false);
      assert.equal(withWindowLock(path, () => "retry"), "retry");
    });
  });

  it("reaps a lock whose creator has exited", () => {
    inDirectory(directory => {
      const dead = spawnSync(process.execPath, ["-e", ""], { timeout: 5000 });
      assert.equal(dead.status, 0);
      const path = join(directory, "lock");
      mkdirSync(path);
      writeFileSync(join(path, "owner"), `${dead.pid}-old-claim\n`);
      assert.equal(withWindowLock(path, () => "recovered"), "recovered");
      assert.equal(existsSync(path), false);
    });
  });

  it("serializes concurrent creators across independent processes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-window-lock-test-"));
    const lockPath = join(directory, "lock");
    const countPath = join(directory, "count");
    writeFileSync(countPath, "0");
    const moduleUrl = new URL("../pi-extension/subagents/window-lock.ts", import.meta.url).href;
    const script = `
      import { withWindowLock } from ${JSON.stringify(moduleUrl)};
      import { readFileSync, writeFileSync } from 'node:fs';
      withWindowLock(${JSON.stringify(lockPath)}, () => {
        const count = Number(readFileSync(${JSON.stringify(countPath)}, 'utf8'));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
        writeFileSync(${JSON.stringify(countPath)}, String(count + 1));
      });
    `;
    const children = Array.from({ length: 6 }, () => spawn(process.execPath,
      ["--input-type=module", "-e", script], { stdio: "pipe", timeout: 15_000 }));
    try {
      await Promise.all(children.map(child => new Promise<void>((resolve, reject) => {
        let stderr = "";
        child.stderr.on("data", data => { stderr += data; });
        child.on("error", reject);
        child.on("close", code => code === 0 ? resolve() : reject(new Error(stderr || `Exit ${code}`)));
      })));
      assert.equal(readFileSync(countPath, "utf8"), "6");
      assert.equal(existsSync(lockPath), false);
    } finally {
      for (const child of children) child.kill();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
