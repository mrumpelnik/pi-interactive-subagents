import { after, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const originalEnv = { ...process.env };
const root = `block:rex-test-${process.pid}`;
const server = "unix:///test/rex%20server.sock";
const stateKey = createHash("sha256").update(`${server}\0${root}`).digest("hex");
const stateDir = join(tmpdir(), "pi-subagents-rex", stateKey);
let windows: any[] = [];
let nextId = 0;
let calls: string[][] = [];
let captured = "";
let available = new Set(["rex"]);
let failCapture = false;
let failSend = false;
let failInspect = false;

function run(command: string, args: string[]): string {
  if (command === "sh") {
    const name = args.at(-1)!.split(" ").at(-1)!;
    if (!available.has(name)) throw new Error("not installed");
    return `/bin/${name}`;
  }
  assert.equal(command, "rex", "must not invoke tmux in a native Rex session");
  assert.equal(args[0], "--autostart=false");
  args = args.slice(1);
  calls.push(args);
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  if (args[0] === "session" && args[1] === "inspect") assert.equal(args[2], root);
  else assert.equal(value("-s"), root);
  const block = () => windows.flatMap(w => w.layers.flatMap((l: any) => l.blocks))
    .find((b: any) => b.block_id === value("-b"));
  if (args[0] === "session" && args[1] === "inspect") {
    if (failInspect) throw new Error("connection denied");
    return JSON.stringify({ windows });
  }
  if (args[0] === "window" && args[1] === "new") {
    assert.ok(args.includes("--focus=false"));
    const id = `block:${++nextId}`;
    const w = { window_id: `window:${nextId}`, layers: [{ blocks: [{ block_id: id }] }] };
    windows.push(w);
    return JSON.stringify({ window_id: w.window_id, block_ids: [id] });
  }
  if (args[0] === "split") {
    assert.ok(args.includes("--focus=false"));
    const w = windows.find(w => w.layers.some((l: any) => l.blocks.includes(block())));
    assert.ok(w, "split must anchor to a live pane");
    const id = `block:${++nextId}`;
    w.layers[0].blocks.push({ block_id: id });
    return JSON.stringify({ block_ids: [id, value("-b")] });
  }
  if (args[0] === "capture") {
    if (failCapture) throw new Error("capture failed");
    assert.ok(block());
    return captured;
  }
  if (args[0] === "block" && args[1] === "close") {
    const id = args[2];
    for (const w of windows) for (const l of w.layers) l.blocks = l.blocks.filter((b: any) => b.block_id !== id);
    windows = windows.filter(w => w.layers.some((l: any) => l.blocks.length));
    return "";
  }
  if (args[0] === "send" || args[0] === "send-key") {
    if (args[0] === "send") assert.ok(args.includes("--submit"), "text must be submitted atomically");
    if (args[0] === "send-key") assert.equal(args.at(-1), "escape");
    if (failSend) throw new Error("input failed");
    assert.ok(block());
    return "";
  }
  if (args[0] === "focus") return "";
  throw new Error(`Unexpected Rex command: ${args.join(" ")}`);
}

mock.method(childProcess, "execFileSync", (command: string, args: string[]) => run(command, args));
const originalExecFile = childProcess.execFile;
childProcess.execFile = Object.assign(
  (command: string, args: string[], options: any, callback: any) => {
    try { callback(null, run(command, args), ""); } catch (error) { callback(error); }
  },
  { [promisify.custom]: async (command: string, args: string[]) => ({ stdout: run(command, args), stderr: "" }) },
) as any;
syncBuiltinESMExports();
const mux = await import("../pi-extension/subagents/mux.ts");
const rex = await import("../pi-extension/subagents/rex.ts");

beforeEach(() => {
  delete process.env.REX_SESSION;
  process.env.REX_BLOCK = "block:parent";
  process.env.REX_SERVER = server;
  process.env.PI_SUBAGENT_ROOT_OWNER = root;
  delete process.env.TMUX;
  delete process.env.TMUX_PANE;
  rmSync(stateDir, { recursive: true, force: true });
  windows = [];
  calls = [];
  captured = "";
  failCapture = false;
  failSend = false;
  failInspect = false;
  available = new Set(["rex"]);
});

after(() => {
  rmSync(stateDir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  mock.restoreAll();
  childProcess.execFile = originalExecFile;
  syncBuiltinESMExports();
});

describe("multiplexer selection", () => {
  it("recognizes block-only Rex environments and decodes the sandbox socket path", () => {
    assert.equal(process.env.REX_SESSION, undefined);
    assert.equal(mux.isMuxAvailable(), true);
    assert.equal(mux.muxSocketPath(), "/test/rex server.sock");
    assert.equal(mux.muxOwnerToken(), root);
  });

  it("ignores obsolete session IDs when targeting the root block", () => {
    process.env.REX_SESSION = "session:stale";
    const pane = mux.createSurface("modern");
    mux.sendCommand(pane, "echo modern");
    assert.equal(mux.surfaceExists(pane), true);
  });

  it("keeps tmux when Pi is running inside tmux in Rex", () => {
    available.add("tmux");
    process.env.TMUX = "/test/tmux,123,0";
    process.env.TMUX_PANE = "%1";
    assert.equal(mux.muxSocketPath(), "/test/tmux");
  });

  it("rejects a plain terminal or a missing Rex executable", () => {
    available.delete("rex");
    assert.equal(mux.isMuxAvailable(), false);
    available.add("rex");
    delete process.env.REX_BLOCK;
    assert.equal(mux.isMuxAvailable(), false);
    assert.equal(mux.muxSocketPath(), null);
    assert.match(mux.muxSetupHint(), /Rex/);
    assert.throws(() => mux.createSurface("no-backend"), /Rex|tmux/);
  });

  it("uses the parent block as root owner and rejects invalid socket URLs", () => {
    delete process.env.PI_SUBAGENT_ROOT_OWNER;
    assert.equal(mux.muxOwnerToken(), "block:parent");
    for (const address of ["tcp://localhost:1234", "unix:///%zz", "unix://remote/socket"]) {
      process.env.REX_SERVER = address;
      assert.equal(mux.muxSocketPath(), null);
    }
  });
});

describe("Rex surfaces", () => {
  it("shares one background tab with nested descendants and another module instance", async () => {
    const first = mux.createSurface("first", "/project with spaces");
    process.env.REX_BLOCK = first;
    const descendant = await import(`../pi-extension/subagents/rex.ts?nested=${Date.now()}`);
    const second = descendant.createSurface("nested");
    assert.notEqual(first, second);
    assert.equal(windows.length, 1);
    assert.equal(calls.filter(c => c[0] === "window" && c[1] === "new").length, 1);
    assert.ok(mux.getAgentWindowId());
    assert.equal(mux.surfaceExists(first), true);
    assert.equal(mux.surfaceExists("block:missing"), false);
  });

  it("submits text atomically, dispatches Escape, and propagates input failures", () => {
    const pane = mux.createSurface("input");
    mux.sendCommand(pane, "echo 'hello world'");
    mux.sendInterrupt(pane);
    assert.deepEqual(calls.filter(c => c[0] === "send"), [
      ["send", "-s", root, "-b", pane, "--submit", "--", "echo 'hello world'"],
    ]);
    assert.ok(!calls.some(c => c[0] === "send-key" && c.at(-1) === "enter"));
    assert.ok(calls.some(c => c[0] === "send-key" && c.at(-1) === "escape"));
    failSend = true;
    assert.throws(() => mux.sendCommand(pane, "hello"), /input failed/);
  });

  it("preserves multiline and option-like text in one atomic submission", () => {
    const pane = mux.createSurface("literal");
    const text = "--help\nquoted 'text' and \"text\"\n";
    mux.sendCommand(pane, text);
    assert.deepEqual(calls.filter(c => c[0] === "send"), [
      ["send", "-s", root, "-b", pane, "--submit", "--", text],
    ]);
  });

  it("reads recent unwrapped output synchronously and asynchronously", async () => {
    const pane = mux.createSurface("capture");
    captured = "old\nrecent\n__SUBAGENT_DONE_run_0__\n\n";
    assert.equal(mux.readScreen(pane, 2), "recent\n__SUBAGENT_DONE_run_0__");
    assert.equal(await mux.readScreenAsync(pane, 2), "recent\n__SUBAGENT_DONE_run_0__");
    assert.ok(calls.filter(c => c[0] === "capture").every(c => c.includes("--unwrap")));
    failCapture = true;
    await assert.rejects(mux.readScreenAsync(pane), /capture failed/);
  });

  it("uses the selected backend for completion polling", async () => {
    const pane = mux.createSurface("poll");
    captured = "__SUBAGENT_DONE_run_7__\n";
    assert.deepEqual(await mux.pollForExit(pane, new AbortController().signal, {
      interval: 1, sentinelToken: "run",
    }), { reason: "sentinel", exitCode: 7 });
  });

  it("sends long commands via a quoted script path", () => {
    const pane = mux.createSurface("script");
    const path = join(stateDir, "launch with spaces.sh");
    assert.equal(mux.sendLongCommand(pane, "echo hello", { scriptPath: path }), path);
    assert.match(readFileSync(path, "utf8"), /echo hello/);
    assert.ok(calls.some(c => c[0] === "send" && c.at(-1) === `bash '${path}'`));
  });

  it("focuses, cleans up, and lazily recreates its owned workspace", () => {
    assert.equal(mux.focusAgentWindow(), false);
    const first = mux.createSurface("first");
    const second = mux.createSurface("second");
    assert.equal(mux.focusAgentWindow(second), true);
    mux.closeSurface(first);
    assert.equal(mux.surfaceExists(first), false);
    assert.equal(mux.surfaceExists(second), true);
    assert.equal(mux.closeAgentWindow(), true);
    assert.equal(windows.length, 0);
    assert.equal(mux.closeAgentWindow(), false);
    assert.notEqual(mux.createSurface("recreated"), second);
  });

  it("never closes unowned panes, even when they share the agent tab", () => {
    const pane = mux.createSurface("owned");
    windows[0].layers[0].blocks.push({ block_id: "block:unrelated" });
    mux.closeSurface("block:unrelated");
    assert.equal(mux.surfaceExists("block:unrelated"), true);
    assert.equal(mux.closeAgentWindow(), true);
    assert.equal(mux.surfaceExists(pane), false);
    assert.equal(mux.surfaceExists("block:unrelated"), true);
  });

  it("does not claim an unrelated tab after its window is closed manually", () => {
    mux.createSurface("old");
    windows = [{ window_id: "window:user", layers: [{ blocks: [{ block_id: "block:user" }] }] }];
    const pane = mux.createSurface("new");
    assert.equal(windows.length, 2);
    mux.closeAgentWindow();
    assert.equal(mux.surfaceExists(pane), false);
    assert.equal(mux.surfaceExists("block:user"), true);
  });

  it("does not treat connection failures as pane exits or erase ownership", async () => {
    const pane = mux.createSurface("running");
    failInspect = true;
    assert.throws(() => mux.surfaceExists(pane), /connection denied/);
    await assert.rejects(mux.pollForExit(pane, new AbortController().signal, { interval: 1 }), /connection denied/);
    assert.throws(() => mux.closeAgentWindow(), /connection denied/);
    failInspect = false;
    assert.equal(mux.surfaceExists(pane), true);
    assert.equal(mux.closeAgentWindow(), true);
  });

  it("refuses corrupted ownership records rather than claiming user tabs", () => {
    mux.createSurface("owned");
    writeFileSync(join(stateDir, "workspace.json"), '{"window":null,"blocks":[42]}');
    assert.throws(() => mux.closeAgentWindow(), /Invalid Rex/);
    assert.throws(() => mux.createSurface("refused"), /Invalid Rex/);
    assert.equal(windows.length, 1);
  });

  it("can close an owned pane moved into a user tab without closing user panes", () => {
    const pane = mux.createSurface("moved");
    windows = [{ window_id: "window:user", layers: [{ blocks: [{ block_id: pane }, { block_id: "block:user" }] }] }];
    assert.equal(mux.getAgentWindowId(), null);
    assert.equal(mux.focusAgentWindow(pane), true);
    assert.equal(mux.closeAgentWindow(), true);
    assert.equal(mux.surfaceExists(pane), false);
    assert.equal(mux.surfaceExists("block:user"), true);
  });

  it("honors explicit split direction only within the owned workspace", () => {
    const pane = mux.createSurface("first");
    rex.createSurfaceSplit("below", "down", pane);
    assert.ok(calls.some(c => c[0] === "split" && c.includes("below")));
    rex.createSurfaceSplit("safe", "left", "block:parent");
    assert.ok(!calls.some(c => c[0] === "split" && c.includes("block:parent")));
  });
});
