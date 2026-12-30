/**
 * Live stream decoders for `claude` (`stream-json`), `codex` (`--json`), and
 * `agy` (`stream-json` / `json`).
 *
 * Line-buffered and pure: feeds arbitrary UTF-8 chunks, emits normalized
 * `StreamEvent`s via `onEvent`, tracks active tool calls (so the watchdog can
 * distinguish `tool_progress` heartbeats from stalls), and accumulates the
 * final assistant text, session ID, and usage.
 */
import { detectClaudeEnvelopeDenial } from "../lib/denial.ts";
import type { HarnessName, StreamEvent, TokenUsage, UsageBaseline } from "./types.ts";
import { parseHarnessUsage } from "./usage.ts";

export interface StreamDecoderState {
  sessionId?: string;
  model?: string;
  finalText: string;
  turnEnded: boolean;
  turnIsError: boolean;
  permissionDenial?: string;
  lastError?: string;
  eventsCount: number;
  activeTools: ReadonlySet<string>;
  usage: TokenUsage | null;
}

export interface StreamDecoder {
  push(chunk: string): void;
  finish(): StreamDecoderState;
  readonly state: StreamDecoderState;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function createStreamDecoder(
  harness: HarnessName,
  onEvent?: (event: StreamEvent) => void,
  opts?: { model?: string; baseline?: UsageBaseline },
): StreamDecoder {
  let lineBuf = "";
  const activeTools = new Set<string>();
  const textParts: string[] = [];
  const rawLines: string[] = [];
  let explicitResultText: string | undefined;
  let sessionId: string | undefined;
  let model: string | undefined = opts?.model;
  let turnEnded = false;
  let turnIsError = false;
  let permissionDenial: string | undefined;
  let lastError: string | undefined;
  let eventsCount = 0;
  let latestUsage: TokenUsage | null = null;
  let syntheticToolCounter = 0;

  const emit = (ev: StreamEvent): void => {
    eventsCount += 1;
    if (ev.type === "tool_start") {
      activeTools.add(ev.toolId ?? `${ev.toolName}:${++syntheticToolCounter}`);
    } else if (ev.type === "tool_end") {
      if (ev.toolId && activeTools.has(ev.toolId)) {
        activeTools.delete(ev.toolId);
      } else {
        // Fallback: remove first matching tool by name or oldest active tool.
        const match = [...activeTools].find((k) => ev.toolName && k.startsWith(`${ev.toolName}:`));
        if (match) activeTools.delete(match);
        else {
          const first = activeTools.values().next().value;
          if (first !== undefined) activeTools.delete(first);
        }
      }
    } else if (ev.type === "turn_end") {
      turnEnded = true;
      if (ev.isError) turnIsError = true;
      if (ev.sessionId) sessionId = ev.sessionId;
      if (ev.resultText !== undefined) explicitResultText = ev.resultText;
      if (ev.usage) latestUsage = ev.usage;
      activeTools.clear();
    } else if (ev.type === "usage") {
      latestUsage = ev.usage;
    } else if (ev.type === "init") {
      if (ev.sessionId) sessionId = ev.sessionId;
      if (ev.model) model = ev.model;
    }
    try {
      onEvent?.(ev);
    } catch {
      // Never let a user callback break stream decoding.
    }
  };

  const handleClaudeLine = (rec: Record<string, unknown>, rawLine: string): void => {
    const type = str(rec.type);
    const subtype = str(rec.subtype);

    if (type === "system") {
      if (subtype === "init") {
        emit({
          type: "init",
          harness: "claude",
          sessionId: str(rec.session_id),
          model: str(rec.model),
          raw: rec,
        });
        return;
      }
      if (subtype === "tool_progress") {
        emit({
          type: "tool_progress",
          toolId: str(rec.tool_use_id) ?? str(rec.tool_id),
          toolName: str(rec.tool_name),
          elapsedMs: num(rec.elapsed_time_seconds) !== undefined ? Math.round(num(rec.elapsed_time_seconds)! * 1000) : num(rec.elapsed_ms),
          detail: str(rec.message) ?? str(rec.detail),
          raw: rec,
        });
        return;
      }
      return;
    }

    if (type === "tool_progress" || type === "progress") {
      emit({
        type: "tool_progress",
        toolId: str(rec.tool_use_id) ?? str(rec.tool_id),
        toolName: str(rec.tool_name) ?? str(rec.name),
        elapsedMs: num(rec.elapsed_time_seconds) !== undefined ? Math.round(num(rec.elapsed_time_seconds)! * 1000) : num(rec.elapsed_ms),
        detail: str(rec.message) ?? str(rec.detail) ?? str(rec.content),
        raw: rec,
      });
      return;
    }

    if (type === "stream_event") {
      const inner = asRecord(rec.event);
      if (!inner) return;
      const evType = str(inner.type);
      if (evType === "content_block_delta") {
        const delta = asRecord(inner.delta);
        if (!delta) return;
        const deltaType = str(delta.type);
        if (deltaType === "text_delta" && typeof delta.text === "string") {
          textParts.push(delta.text);
          emit({ type: "text", text: delta.text, delta: true, raw: rec });
        } else if (deltaType === "thinking_delta" && typeof delta.thinking === "string") {
          emit({ type: "thinking", text: delta.thinking, delta: true, raw: rec });
        }
      } else if (evType === "content_block_start") {
        const block = asRecord(inner.content_block);
        if (block && str(block.type) === "tool_use") {
          emit({
            type: "tool_start",
            toolId: str(block.id),
            toolName: str(block.name) ?? "tool",
            input: block.input,
            raw: rec,
          });
        }
      }
      return;
    }

    if (type === "assistant") {
      const msg = asRecord(rec.message);
      if (!msg) return;
      if (str(msg.model)) model = str(msg.model);
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const rawBlock of content) {
        const block = asRecord(rawBlock);
        if (!block) continue;
        const bType = str(block.type);
        if (bType === "text" && typeof block.text === "string") {
          // Only append when partial streaming didn't already stream chunks, or record latest full text.
          if (textParts.length === 0) textParts.push(block.text);
          emit({ type: "text", text: block.text, delta: false, raw: rec });
        } else if (bType === "thinking" && typeof block.thinking === "string") {
          emit({ type: "thinking", text: block.thinking, delta: false, raw: rec });
        } else if (bType === "tool_use") {
          const toolId = str(block.id);
          // Avoid double-tracking if content_block_start already registered this toolId.
          if (!toolId || !activeTools.has(toolId)) {
            emit({
              type: "tool_start",
              toolId,
              toolName: str(block.name) ?? "tool",
              input: block.input,
              raw: rec,
            });
          }
        }
      }
      const u = parseHarnessUsage("claude", rawLine, { model, baseline: opts?.baseline });
      if (u) emit({ type: "usage", usage: u, raw: rec });
      return;
    }

    if (type === "user") {
      const msg = asRecord(rec.message);
      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (const rawBlock of content) {
        const block = asRecord(rawBlock);
        if (!block || str(block.type) !== "tool_result") continue;
        emit({
          type: "tool_end",
          toolId: str(block.tool_use_id),
          isError: block.is_error === true,
          output: typeof block.content === "string" ? block.content : undefined,
          raw: rec,
        });
      }
      return;
    }

    if (type === "result" || (type === null && "session_id" in rec && "result" in rec)) {
      const u = parseHarnessUsage("claude", rawLine, { model, baseline: opts?.baseline });
      if (u) emit({ type: "usage", usage: u, raw: rec });
      const denied = detectClaudeEnvelopeDenial(rec);
      if (denied !== undefined) permissionDenial = denied;
      emit({
        type: "turn_end",
        sessionId: str(rec.session_id),
        resultText: typeof rec.result === "string" ? rec.result : undefined,
        isError: rec.is_error === true,
        usage: u ?? undefined,
        raw: rec,
      });
      return;
    }

    if (type === "error") {
      const errObj = asRecord(rec.error);
      const msg = str(errObj?.message) ?? str(rec.message) ?? rawLine;
      lastError = msg;
      emit({
        type: "error",
        message: msg,
        code: str(errObj?.type) ?? str(rec.code),
        raw: rec,
      });
      return;
    }

    emit({ type: "raw", stream: "stdout", line: rawLine });
  };

  const handleCodexLine = (rec: Record<string, unknown>, rawLine: string): void => {
    const type = str(rec.type);

    if (type === "thread.started") {
      emit({
        type: "init",
        harness: "codex",
        sessionId: str(rec.thread_id),
        model: str(rec.model),
        raw: rec,
      });
      return;
    }

    if (type === "item.started" || type === "item.updated" || type === "item.completed") {
      const item = asRecord(rec.item);
      if (!item) return;
      const itemType = str(item.type) ?? "";
      const itemId = str(item.id);

      if (itemType === "agent_message") {
        if (typeof item.text === "string") {
          if (type === "item.completed") explicitResultText = item.text;
          emit({ type: "text", text: item.text, delta: type === "item.updated", raw: rec });
        }
        return;
      }

      if (itemType === "reasoning") {
        const text = typeof item.text === "string" ? item.text : "";
        if (text) emit({ type: "thinking", text, delta: type === "item.updated", raw: rec });
        return;
      }

      // Tool / command / file-change items
      const toolName = str(item.tool) ?? str(item.name) ?? itemType;
      if (type === "item.started") {
        emit({ type: "tool_start", toolId: itemId, toolName, input: item.command ?? item.arguments, raw: rec });
      } else if (type === "item.updated") {
        emit({
          type: "tool_progress",
          toolId: itemId,
          toolName,
          detail: str(item.aggregated_output) ?? str(item.status),
          raw: rec,
        });
      } else {
        const exitCode = num(item.exit_code);
        emit({
          type: "tool_end",
          toolId: itemId,
          toolName,
          isError: item.status === "failed" || (exitCode !== undefined && exitCode !== 0),
          output: str(item.aggregated_output) ?? str(item.output),
          raw: rec,
        });
      }
      return;
    }

    if (type === "turn.completed") {
      const u = parseHarnessUsage("codex", rawLine, { model, baseline: opts?.baseline });
      if (u) emit({ type: "usage", usage: u, raw: rec });
      emit({
        type: "turn_end",
        sessionId,
        resultText: explicitResultText,
        isError: false,
        usage: u ?? undefined,
        raw: rec,
      });
      return;
    }

    if (type === "turn.failed" || type === "error") {
      const errObj = asRecord(rec.error);
      const msg = str(errObj?.message) ?? str(rec.message) ?? "codex error";
      lastError = msg;
      emit({ type: "error", message: msg, raw: rec });
      if (type === "turn.failed") {
        emit({ type: "turn_end", sessionId, isError: true, raw: rec });
      }
      return;
    }

    emit({ type: "raw", stream: "stdout", line: rawLine });
  };

  const handleAgyLine = (rec: Record<string, unknown>, rawLine: string): void => {
    const type = str(rec.type);

    if (type === "init" || type === "system" || type === "session") {
      emit({
        type: "init",
        harness: "agy",
        sessionId: str(rec.conversation_id) ?? str(rec.session_id),
        model: str(rec.model),
        raw: rec,
      });
      return;
    }

    if (type === "tool_progress" || type === "progress") {
      emit({
        type: "tool_progress",
        toolId: str(rec.tool_id) ?? str(rec.id),
        toolName: str(rec.tool_name) ?? str(rec.tool),
        elapsedMs: num(rec.elapsed_ms),
        detail: str(rec.message) ?? str(rec.detail),
        raw: rec,
      });
      return;
    }

    if (type === "tool_start" || type === "tool_use" || type === "tool_call") {
      emit({
        type: "tool_start",
        toolId: str(rec.tool_id) ?? str(rec.id),
        toolName: str(rec.tool_name) ?? str(rec.name) ?? str(rec.tool) ?? "tool",
        input: rec.input ?? rec.args,
        raw: rec,
      });
      return;
    }

    if (type === "tool_end" || type === "tool_result") {
      emit({
        type: "tool_end",
        toolId: str(rec.tool_id) ?? str(rec.id),
        toolName: str(rec.tool_name) ?? str(rec.name),
        isError: rec.is_error === true || rec.status === "error",
        output: str(rec.output) ?? str(rec.content),
        raw: rec,
      });
      return;
    }

    if (type === "thinking" || type === "thought") {
      const text = str(rec.text) ?? str(rec.content) ?? str(rec.delta);
      if (text) emit({ type: "thinking", text, delta: type === "thinking" && rec.delta !== undefined, raw: rec });
      return;
    }

    if (type === "text" || type === "delta" || type === "message" || type === "assistant" || type === "content") {
      const text = typeof rec.text === "string"
        ? rec.text
        : typeof rec.delta === "string"
          ? rec.delta
          : typeof rec.content === "string"
            ? rec.content
            : undefined;
      if (text !== undefined && text.length > 0) {
        textParts.push(text);
        emit({ type: "text", text, delta: type === "delta" || typeof rec.delta === "string", raw: rec });
      }
      const u = parseHarnessUsage("agy", rawLine, { model, baseline: opts?.baseline });
      if (u) emit({ type: "usage", usage: u, raw: rec });
      return;
    }

    if (type === "usage") {
      const u = parseHarnessUsage("agy", rawLine, { model, baseline: opts?.baseline });
      if (u) emit({ type: "usage", usage: u, raw: rec });
      return;
    }

    if (type === "error") {
      const msg = str(rec.message) ?? str(rec.error) ?? rawLine;
      lastError = msg;
      emit({
        type: "error",
        message: msg,
        code: str(rec.code) ?? str(rec.status),
        raw: rec,
      });
      return;
    }

    if (
      type === "result" ||
      type === "turn_end" ||
      (type === null && typeof rec.conversation_id === "string" && typeof rec.response === "string")
    ) {
      const u = parseHarnessUsage("agy", rawLine, { model, baseline: opts?.baseline });
      if (u) emit({ type: "usage", usage: u, raw: rec });
      const status = str(rec.status)?.toUpperCase();
      const isError = rec.is_error === true || status === "ERROR";
      const responseText =
        typeof rec.response === "string"
          ? rec.response
          : typeof rec.result === "string"
            ? rec.result
            : undefined;
      emit({
        type: "turn_end",
        sessionId: str(rec.conversation_id) ?? str(rec.session_id),
        resultText: responseText,
        isError,
        usage: u ?? undefined,
        raw: rec,
      });
      return;
    }

    emit({ type: "raw", stream: "stdout", line: rawLine });
  };

  const processLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;

    // Handle AGY_ERROR: {...} prefix lines cleanly.
    if (harness === "agy" && trimmed.startsWith("AGY_ERROR:")) {
      const payload = trimmed.slice("AGY_ERROR:".length).trim();
      try {
        const parsed: unknown = JSON.parse(payload);
        const rec = asRecord(parsed);
        emit({
          type: "error",
          message: str(rec?.short_error) ?? payload,
          code: str(rec?.status),
          raw: rec ?? payload,
        });
        return;
      } catch {
        // Fall through to raw line.
      }
    }

    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const rec = asRecord(parsed);
        if (rec) {
          if (harness === "claude") handleClaudeLine(rec, trimmed);
          else if (harness === "codex") handleCodexLine(rec, trimmed);
          else handleAgyLine(rec, trimmed);
          return;
        }
      } catch {
        // Not valid JSON on this line; treat as raw text.
      }
    }

    rawLines.push(rawLine);
    emit({ type: "raw", stream: "stdout", line: rawLine });
  };

  const snapshot = (): StreamDecoderState => ({
    sessionId,
    model,
    finalText: explicitResultText ?? (textParts.length > 0 ? textParts.join("") : rawLines.join("\n")),
    turnEnded,
    turnIsError,
    ...(permissionDenial !== undefined ? { permissionDenial } : {}),
    ...(lastError !== undefined ? { lastError } : {}),
    eventsCount,
    activeTools,
    usage: latestUsage,
  });

  return {
    push(chunk: string): void {
      if (!chunk) return;
      lineBuf += chunk;
      let nlIdx: number;
      while ((nlIdx = lineBuf.indexOf("\n")) !== -1) {
        const line = lineBuf.slice(0, nlIdx).replace(/\r$/, "");
        lineBuf = lineBuf.slice(nlIdx + 1);
        processLine(line);
      }
    },
    finish(): StreamDecoderState {
      if (lineBuf.length > 0) {
        const tail = lineBuf.replace(/\r$/, "");
        lineBuf = "";
        processLine(tail);
      }
      return snapshot();
    },
    get state(): StreamDecoderState {
      return snapshot();
    },
  };
}
