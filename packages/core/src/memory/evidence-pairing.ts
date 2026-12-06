import type { MemorySessionRecord, MemoryToolCall } from "./session-source.js";

type RawCall = { readonly name: string; readonly callId?: unknown };
type SelectedCall = { readonly original: RawCall; readonly preview: MemoryToolCall };
type Pending = {
  name: string;
  call: MemoryToolCall;
  results: number;
  result?: MemorySessionRecord;
};

const boundedId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;
const boundedName = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 256;

/** Pair only complete IDs in an original contiguous batch; never expose those IDs or arguments. */
export class MemoryEvidencePairing {
  #pending = new Map<string, Pending>();

  assistant(raw: readonly RawCall[], selected: readonly SelectedCall[]): void {
    this.boundary();
    const wanted = new Set(
      selected.map(({ original }) => original.callId).filter((id): id is string => boundedId(id)),
    );
    const counts = new Map<string, number>();
    for (const call of raw) {
      if (boundedId(call.callId) && wanted.has(call.callId))
        counts.set(call.callId, (counts.get(call.callId) ?? 0) + 1);
    }
    for (const { original, preview } of selected) {
      if (
        boundedId(original.callId) &&
        boundedName(original.name) &&
        counts.get(original.callId) === 1
      ) {
        this.#pending.set(original.callId, {
          name: original.name,
          call: preview,
          results: 0,
        });
      }
    }
  }

  tool(callId: unknown, name: unknown, preview: MemorySessionRecord): void {
    if (!boundedId(callId)) return;
    const pending = this.#pending.get(callId);
    if (pending === undefined) return;
    pending.results += 1;
    if (boundedName(name) && name === pending.name) pending.result = preview;
  }

  boundary(): void {
    for (const item of this.#pending.values()) {
      if (item.results !== 1 || item.result === undefined) continue;
      const pair = {};
      item.call.pair = pair;
      item.result.resultPair = pair;
    }
    this.#pending.clear();
  }
}

// Task tool names were previously absent from the memory view. Only expose fixed host names.
const taskToolNames = new Set([
  "read_file",
  "list_dir",
  "grep",
  "glob",
  "write_file",
  "edit_file",
  "apply_patch",
  "bash",
  "spawn_ant",
  "wait_ants",
  "list_collaborators",
  "send_message",
]);

export function memoryTaskToolName(name: string): string {
  return taskToolNames.has(name) ? name : "[其他工具]";
}
