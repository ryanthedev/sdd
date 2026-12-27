/**
 * 3-limit watchdog controller (`wallMs`, `idleMs`, `toolStallMs`) plus
 * `turnEndGraceMs` post-turn reaping for hanging background tasks.
 *
 * Distinction between idle and tool stall:
 *   - Any stdout/stderr output or stream event resets `idleMs`.
 *   - `tool_start` arms `toolStallMs` (while at least one tool is active).
 *   - `tool_progress` is a heartbeat: it resets BOTH `toolStallMs` and `idleMs`
 *     without clearing the active tool, so a long-running tool emitting heartbeats
 *     is never mistaken for a stalled tool.
 *   - `tool_end` decrements active tools; when active tools reach 0, `toolStallMs`
 *     is disarmed.
 *   - `turn_end` disarms `idleMs` and `toolStallMs` and arms `turnEndGraceMs`:
 *     if the child process fails to exit within `turnEndGraceMs` (e.g. a hanging
 *     background task keeping pipes open), the watchdog fires `"turn_end_grace"`.
 */
import type { KillReason, StreamEvent, WatchdogConfig } from "./types.ts";

/** Max timer delay well below Node/Bun's 32-bit signed int overflow (2^31 - 1). */
const MAX_TIMER_MS = 24 * 60 * 60 * 1000;

function validMs(v: number | undefined): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined;
  return Math.min(Math.floor(v), MAX_TIMER_MS);
}

export class WatchdogController {
  readonly #wallMs?: number;
  readonly #idleMs?: number;
  readonly #toolStallMs?: number;
  readonly #turnEndGraceMs?: number;
  readonly #onTrigger: (reason: KillReason) => void;

  #wallTimer?: ReturnType<typeof setTimeout>;
  #idleTimer?: ReturnType<typeof setTimeout>;
  #toolStallTimer?: ReturnType<typeof setTimeout>;
  #turnEndTimer?: ReturnType<typeof setTimeout>;
  #activeToolCount = 0;
  #turnEnded = false;
  #triggeredReason?: KillReason;
  #disposed = false;

  constructor(config: WatchdogConfig | undefined, onTrigger: (reason: KillReason) => void) {
    this.#wallMs = validMs(config?.wallMs);
    this.#idleMs = validMs(config?.idleMs);
    this.#toolStallMs = validMs(config?.toolStallMs);
    this.#turnEndGraceMs = validMs(config?.turnEndGraceMs);
    this.#onTrigger = onTrigger;
  }

  get triggeredReason(): KillReason | undefined {
    return this.#triggeredReason;
  }

  get activeToolCount(): number {
    return this.#activeToolCount;
  }

  start(): void {
    if (this.#disposed) return;
    if (this.#wallMs !== undefined) {
      this.#wallTimer = setTimeout(() => this.#fire("wall"), this.#wallMs);
      this.#wallTimer.unref?.();
    }
    this.#resetIdle();
  }

  /** Call on any raw stdout/stderr chunk received from the child. */
  onActivity(): void {
    if (this.#disposed || this.#triggeredReason !== undefined || this.#turnEnded) return;
    this.#resetIdle();
  }

  /** Call on every decoded `StreamEvent` to update tool-stall and turn-end timers. */
  onEvent(event: StreamEvent): void {
    if (this.#disposed || this.#triggeredReason !== undefined) return;
    if (!this.#turnEnded) this.#resetIdle();

    switch (event.type) {
      case "tool_start":
        this.#activeToolCount += 1;
        this.#resetToolStall();
        break;
      case "tool_progress":
        // Heartbeat: keeps both idle and tool_stall alive without ending the tool.
        if (this.#activeToolCount === 0) this.#activeToolCount = 1;
        this.#resetToolStall();
        break;
      case "tool_end":
        this.#activeToolCount = Math.max(0, this.#activeToolCount - 1);
        if (this.#activeToolCount === 0) {
          this.#clearToolStall();
        } else {
          this.#resetToolStall();
        }
        break;
      case "turn_end":
        this.#turnEnded = true;
        this.#activeToolCount = 0;
        this.#clearIdle();
        this.#clearToolStall();
        this.#armTurnEndGrace();
        break;
      default:
        break;
    }
  }

  /** Stop all timers and prevent any further callbacks. */
  dispose(): void {
    this.#disposed = true;
    this.#clearWall();
    this.#clearIdle();
    this.#clearToolStall();
    this.#clearTurnEndGrace();
  }

  #fire(reason: KillReason): void {
    if (this.#disposed || this.#triggeredReason !== undefined) return;
    this.#triggeredReason = reason;
    this.dispose();
    this.#onTrigger(reason);
  }

  #resetIdle(): void {
    this.#clearIdle();
    if (this.#idleMs === undefined || this.#disposed || this.#turnEnded) return;
    this.#idleTimer = setTimeout(() => this.#fire("idle"), this.#idleMs);
    this.#idleTimer.unref?.();
  }

  #resetToolStall(): void {
    this.#clearToolStall();
    if (this.#toolStallMs === undefined || this.#disposed || this.#turnEnded || this.#activeToolCount <= 0) return;
    this.#toolStallTimer = setTimeout(() => this.#fire("tool_stall"), this.#toolStallMs);
    this.#toolStallTimer.unref?.();
  }

  #armTurnEndGrace(): void {
    this.#clearTurnEndGrace();
    if (this.#turnEndGraceMs === undefined || this.#disposed) return;
    this.#turnEndTimer = setTimeout(() => this.#fire("turn_end_grace"), this.#turnEndGraceMs);
    this.#turnEndTimer.unref?.();
  }

  #clearWall(): void {
    if (this.#wallTimer) {
      clearTimeout(this.#wallTimer);
      this.#wallTimer = undefined;
    }
  }

  #clearIdle(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #clearToolStall(): void {
    if (this.#toolStallTimer) {
      clearTimeout(this.#toolStallTimer);
      this.#toolStallTimer = undefined;
    }
  }

  #clearTurnEndGrace(): void {
    if (this.#turnEndTimer) {
      clearTimeout(this.#turnEndTimer);
      this.#turnEndTimer = undefined;
    }
  }
}
