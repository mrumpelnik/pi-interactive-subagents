import * as tmux from "./tmux.ts";
import * as rex from "./rex.ts";
import { sendLongCommand as sendScriptCommand } from "./shell.ts";

export { ROOT_OWNER_ENV } from "./tmux.ts";
export { shellEscape } from "./shell.ts";
export type { PollResult } from "./tmux.ts";

function backend(): typeof tmux | typeof rex {
  // A tmux session nested inside Rex should continue to use tmux panes.
  if (tmux.isTmuxAvailable()) return tmux;
  if (rex.isRexAvailable()) return rex;
  throw new Error(`Subagents require tmux or Rex. ${muxSetupHint()}`);
}

export function isMuxAvailable(): boolean {
  return tmux.isTmuxAvailable() || rex.isRexAvailable();
}

export function muxSetupHint(): string {
  return "Start pi in a Rex terminal or inside tmux (`tmux new -A -s pi 'pi'`).";
}

export function muxSocketPath(): string | null {
  if (tmux.isTmuxAvailable()) return tmux.muxSocketPath();
  if (rex.isRexAvailable()) return rex.muxSocketPath();
  return null;
}

export function muxOwnerToken(): string {
  return backend().muxOwnerToken();
}

export function createSurface(name: string, cwd?: string): string {
  return backend().createSurface(name, cwd);
}

export function createSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  return backend().createSurfaceSplit(name, direction, fromSurface);
}

export function surfaceExists(surface: string): boolean {
  return backend().surfaceExists(surface);
}

export function sendCommand(surface: string, command: string): void {
  backend().sendCommand(surface, command);
}

export function sendInterrupt(surface: string): void {
  backend().sendInterrupt(surface);
}

export function sendLongCommand(
  surface: string,
  command: string,
  options?: { scriptPath?: string; scriptPreamble?: string },
): string {
  return sendScriptCommand(sendCommand, surface, command, options);
}

export function readScreen(surface: string, lines?: number): string {
  return backend().readScreen(surface, lines);
}

export function readScreenAsync(surface: string, lines?: number): Promise<string> {
  return backend().readScreenAsync(surface, lines);
}

export function pollForExit(
  surface: string,
  signal: AbortSignal,
  options: Parameters<typeof tmux.pollForExit>[2],
): Promise<tmux.PollResult> {
  // Reuse the lifecycle protocol, but never fall back to tmux I/O in Rex.
  return tmux.pollForExit(surface, signal, {
    surfaceExists,
    readScreenAsync,
    ...options,
  });
}

export function closeSurface(surface: string): void {
  backend().closeSurface(surface);
}

export function closeAgentWindow(): boolean {
  return backend().closeAgentWindow();
}

export function focusAgentWindow(surface?: string): boolean {
  return backend().focusAgentWindow(surface);
}

export function getAgentWindowId(): string | null {
  return backend().getAgentWindowId();
}
