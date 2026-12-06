// S5 same-handle reload and exact virtual protocol output. No native business FS.
import assert from "node:assert/strict";

const sourcePath = "/mcp-fixture/config.toml";
const output = new URL("../../../packages/api/schema/protocol.json", import.meta.url);
const sourceMaximum = 16 * 1024 * 1024;
export function createMcpManagementFiles(ports) {
  const state = {
    plans: [],
    handles: [],
    reads: 0,
    writes: 0,
    generated: undefined,
    source: Buffer.alloc(0),
  };
  const checked = ports.guard;
  let readBytes = 0;
  const isOutput = (value) => String(value) === output.href;
  const api = {
    open: checked(async (value, flags) => {
      assert.equal(value, sourcePath, "Only the captured trusted source is opened");
      assert.equal(flags, "r");
      assert.ok(state.handles.length < 32 && state.plans.length > 0);
      const plan = state.plans.shift();
      if (plan.openError) throw plan.openError;
      const row = {
        plan,
        reads: [],
        closeAttempts: [],
        closeCalls: 0,
        closed: false,
        position: 0,
        bytes: state.source,
      };
      const handle = {
        read: checked(async (bufferOrOptions, offsetArg, lengthArg, positionArg) => {
          assert.equal(row.closed, false);
          assert.ok(++state.reads <= 4096);
          const object =
            bufferOrOptions && !ArrayBuffer.isView(bufferOrOptions) ? bufferOrOptions : undefined;
          const buffer = object?.buffer ?? bufferOrOptions;
          const offset = object?.offset ?? offsetArg ?? 0;
          const length = object?.length ?? lengthArg ?? buffer.length;
          const position = object?.position ?? positionArg ?? null;
          assert.ok(ArrayBuffer.isView(buffer) && buffer.BYTES_PER_ELEMENT === 1);
          assert.ok(Number.isSafeInteger(offset) && offset >= 0);
          assert.ok(Number.isSafeInteger(length) && length > 0 && length <= 256 * 1024);
          assert.ok(offset + length <= buffer.length);
          assert.ok(
            position === null || position === row.position,
            "No preflight reopen or random source read",
          );
          if (plan.readGate) {
            assert.ok(ports.runtimeGates.has(plan.readGate));
            await plan.readGate.promise;
          }
          if (plan.readError) throw plan.readError;
          const amount = Math.min(length, row.bytes.length - row.position);
          assert.ok(
            row.position + amount <= sourceMaximum + 1,
            "Reload reads at most source maximum plus one",
          );
          row.bytes.copy(buffer, offset, row.position, row.position + amount);
          row.reads.push({ offset, length, position, bytesRead: amount });
          row.position += amount;
          readBytes += amount;
          assert.ok(readBytes <= 40 * 1024 * 1024);
          return { bytesRead: amount, buffer };
        }),
        close: checked(() => {
          assert.ok(++row.closeCalls <= 4 && !row.closed);
          const attempt = { number: row.closeCalls, settled: false, rejected: false };
          row.closeAttempts.push(attempt);
          const original = (async () => {
            if (plan.closeGate) {
              assert.ok(ports.runtimeGates.has(plan.closeGate));
              await plan.closeGate.promise;
            }
            if (plan.closeError) throw plan.closeError;
            row.closed = true;
          })();
          attempt.original = original;
          attempt.observer = original.then(
            (value) => {
              attempt.settled = true;
              attempt.value = value;
            },
            (cause) => {
              attempt.settled = true;
              attempt.rejected = true;
              attempt.cause = cause;
            },
          );
          return original;
        }),
      };
      row.handle = handle;
      state.handles.push(row);
      return handle;
    }),
    mkdir: checked(async (value, options) => {
      assert.equal(String(value), new URL("./", output).href);
      assert.deepEqual({ ...options }, { recursive: true });
    }),
    writeFile: checked(async (value, raw, encoding) => {
      assert.ok(isOutput(value), "Generator writes one exact virtual artifact");
      assert.ok(encoding === undefined || encoding === "utf8");
      assert.equal(typeof raw, "string");
      assert.ok(Buffer.byteLength(raw) <= 2 * 1024 * 1024 && ++state.writes <= 2);
      state.generated = raw;
    }),
    readFile: checked(async (value, encoding) => {
      assert.ok(isOutput(value), "Reload cannot use unbounded readFile");
      assert.equal(encoding, "utf8");
      if (state.generated === undefined)
        throw Object.assign(new Error("Virtual artifact missing"), { code: "ENOENT" });
      return state.generated;
    }),
  };
  return {
    api,
    state,
    sourcePath,
    seed: checked((raw) => {
      const bytes = Buffer.from(raw);
      assert.ok(bytes.length <= sourceMaximum + 2);
      state.source = bytes;
    }),
    planOpen: checked((plan = {}) => {
      assert.ok(state.plans.length < 32);
      state.plans.push(plan);
    }),
    setGenerated: checked((raw) => {
      assert.equal(typeof raw, "string");
      assert.ok(Buffer.byteLength(raw) <= 2 * 1024 * 1024);
      state.generated = raw;
    }),
    assertSettled: checked(() => {
      assert.equal(state.plans.length, 0);
      assert.ok(
        state.handles.every((row) => row.closeAttempts.every((attempt) => attempt.settled)),
      );
      assert.ok(
        state.handles.every((row) => row.closed),
        "Original source handles are actually closed",
      );
    }),
  };
}
