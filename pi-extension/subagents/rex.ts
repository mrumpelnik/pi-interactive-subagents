import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { withWindowLock } from "./window-lock.ts";

const execFileAsync = promisify(execFile);
// Rex capture includes the whole scrollback (up to 64 MiB), not just recent lines.
const CLI_OPTIONS = { encoding: "utf8" as const, maxBuffer: 128 * 1024 * 1024 };

interface Workspace {
  window: string | null;
  blocks: string[];
}
interface RexWindow {
  window_id: string;
  layers: { blocks: { block_id: string }[] }[];
}

export function isRexAvailable(): boolean {
  if (!process.env.REX_SESSION || !process.env.REX_BLOCK) return false;
  try {
    execFileSync("sh", ["-c", "command -v rex"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function session(): string {
  const id = process.env.REX_SESSION;
  if (!id) throw new Error("Subagents require a Rex session or tmux.");
  return id;
}

export function muxOwnerToken(): string {
  const owner = process.env.PI_SUBAGENT_ROOT_OWNER?.trim() || process.env.REX_BLOCK;
  if (!owner) throw new Error("Subagents require a Rex terminal block.");
  return owner;
}

export function muxSocketPath(): string | null {
  try {
    const url = new URL(process.env.REX_SERVER ?? "");
    if (url.protocol !== "unix:" || url.hostname || url.search || url.hash) return null;
    const path = decodeURIComponent(url.pathname);
    return path.startsWith("/") && !path.includes("\0") ? path : null;
  } catch {
    return null;
  }
}

function rex(args: string[]): string {
  // Do not start a new server if the inherited connection is stale.
  return execFileSync("rex", ["--autostart=false", ...args], CLI_OPTIONS).trimEnd();
}

function scope(): string[] {
  return ["-s", session()];
}

function workspaceDirectory(): string {
  const key = createHash("sha256")
    .update(`${process.env.REX_SERVER ?? ""}\0${session()}\0${muxOwnerToken()}`)
    .digest("hex");
  return join(tmpdir(), "pi-subagents-rex", key);
}

function loadWorkspace(): Workspace {
  try {
    const state = JSON.parse(readFileSync(join(workspaceDirectory(), "workspace.json"), "utf8"));
    if ((state.window !== null && typeof state.window !== "string") || !Array.isArray(state.blocks)
      || !state.blocks.every((id: unknown) => typeof id === "string" && id.startsWith("block:"))) {
      throw new Error("Invalid Rex subagent workspace ownership record");
    }
    return state;
  } catch (error: any) {
    if (error?.code === "ENOENT") return { window: null, blocks: [] };
    throw error;
  }
}

function saveWorkspace(state: Workspace): void {
  const path = join(workspaceDirectory(), "workspace.json");
  const temporaryPath = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporaryPath, JSON.stringify(state), { mode: 0o600 });
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

function withWorkspace<T>(operation: (state: Workspace) => T): T {
  return withWindowLock(join(workspaceDirectory(), "lock"), () => operation(loadWorkspace()));
}

function windows(): RexWindow[] {
  const view = JSON.parse(rex(["session", "inspect", session(), "--json"]));
  return view.windows;
}

function blocks(window: RexWindow): string[] {
  return window.layers.flatMap(layer => layer.blocks.map(block => block.block_id));
}

function ownedWindow(state: Workspace, view: RexWindow[]): RexWindow | undefined {
  return view.find(window => window.window_id === state.window
    && blocks(window).some(block => state.blocks.includes(block)));
}

export function surfaceExists(surface: string): boolean {
  // A connection/permission failure is not evidence of a closed pane. Let the
  // caller report the error rather than silently completing a running agent.
  return windows().some(window => blocks(window).includes(surface));
}

function create(
  name: string,
  cwd: string,
  direction?: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  return withWorkspace(state => {
    const view = windows();
    const liveBlocks = new Set(view.flatMap(blocks));
    state.blocks = state.blocks.filter(block => liveBlocks.has(block));
    const window = ownedWindow(state, view);
    const ownedBlocks = window ? blocks(window).filter(block => state.blocks.includes(block)) : [];
    const anchor = fromSurface && ownedBlocks.includes(fromSurface) ? fromSurface : ownedBlocks.at(-1);
    const splitDirection = direction === "up" ? "above" : direction === "down" ? "below" : direction;
    const args = anchor
      ? ["split", ...scope(), "-b", anchor, "--split", splitDirection ?? (ownedBlocks.length % 2 ? "right" : "below"), "--label", name]
      : ["window", "new", ...scope(), "pi-agents"];
    const result = JSON.parse(rex([...args, "-c", cwd, "--focus=false", "--json"]));
    const block = result.block_ids?.[0];
    if (typeof block !== "string" || !block.startsWith("block:")
      || (!anchor && (typeof result.window_id !== "string" || !result.window_id.startsWith("window:")))) {
      throw new Error("Unexpected Rex terminal creation result");
    }
    state.window = window?.window_id ?? result.window_id;
    state.blocks.push(block);
    try {
      saveWorkspace(state);
    } catch (error) {
      // Do not strand an untracked terminal if ownership persistence fails.
      try { rex(["block", "close", block, ...scope()]); } catch {}
      throw error;
    }
    return block;
  });
}

export function createSurface(name: string, cwd = process.cwd()): string {
  return create(name, cwd);
}

export function createSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  return create(name, process.cwd(), direction, fromSurface);
}

export function sendCommand(surface: string, command: string): void {
  rex(["send", ...scope(), "-b", surface, "--", command]);
  rex(["send-key", ...scope(), "-b", surface, "enter"]);
}

export function sendInterrupt(surface: string): void {
  rex(["send-key", ...scope(), "-b", surface, "escape"]);
}

function recentLines(output: string, lines: number): string {
  return output.trimEnd().split("\n").slice(-Math.max(1, lines)).join("\n");
}

function captureArgs(surface: string): string[] {
  return ["capture", ...scope(), "-b", surface, "--trim", "--unwrap"];
}

export function readScreen(surface: string, lines = 50): string {
  return recentLines(rex(captureArgs(surface)), lines);
}

export async function readScreenAsync(surface: string, lines = 50): Promise<string> {
  const { stdout } = await execFileAsync("rex", ["--autostart=false", ...captureArgs(surface)], CLI_OPTIONS);
  return recentLines(stdout, lines);
}

export function closeSurface(surface: string): void {
  withWorkspace(state => {
    if (!state.blocks.includes(surface)) return;
    if (surfaceExists(surface)) rex(["block", "close", surface, ...scope()]);
    state.blocks = state.blocks.filter(block => block !== surface);
    if (!state.blocks.length) state.window = null;
    saveWorkspace(state);
  });
}

export function getAgentWindowId(): string | null {
  const state = loadWorkspace();
  return ownedWindow(state, windows())?.window_id ?? null;
}

export function focusAgentWindow(surface?: string): boolean {
  const state = loadWorkspace();
  const view = windows();
  const target = surface && state.blocks.includes(surface) && view.some(w => blocks(w).includes(surface))
    ? surface : ownedWindow(state, view)?.window_id;
  if (!target) return false;
  rex(["focus", ...scope(), target]);
  return true;
}

export function closeAgentWindow(): boolean {
  return withWorkspace(state => {
    const liveBlocks = new Set(windows().flatMap(blocks));
    let closed = false;
    // Close only recorded blocks, not an entire tab: users may have moved a
    // child elsewhere or added their own pane to the agent tab.
    for (const block of state.blocks) {
      if (!liveBlocks.has(block)) continue;
      rex(["block", "close", block, ...scope()]);
      closed = true;
    }
    saveWorkspace({ window: null, blocks: [] });
    return closed;
  });
}
