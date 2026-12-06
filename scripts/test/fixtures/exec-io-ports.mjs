import assert from "node:assert/strict";
import { createExecRuntimePorts } from "./exec-runtime-ports.mjs";
import { createExecIoFiles } from "./exec-io-files.mjs";
import { createExecIoStreams } from "./exec-io-streams.mjs";

export function createExecIoPorts() {
  const ports = createExecRuntimePorts();
  const files = createExecIoFiles(ports),
    streams = createExecIoStreams(ports);
  ports.ownOwner(streams, streams.close, streams.prove, "original finite streams");
  ports.ownOwner(files, files.close, files.prove, "original finite FileHandles");
  let watched = 0;
  const watch = ports.guard((promise, label = "original CLI IO") => {
    assert.ok(++watched <= 64);
    const row = { promise: ports.ownPromise(promise, label), outcome: undefined };
    Promise.resolve(promise).then(
      ports.guard((value) => {
        row.outcome = { value };
      }),
      ports.guard((error) => {
        row.outcome = { error };
      }),
    );
    return row;
  });
  const flush = ports.guard(async (count = 16) => {
    assert.ok(Number.isInteger(count) && count >= 0 && count <= 128);
    for (let index = 0; index < count; index++) await Promise.resolve();
  });
  return { ...ports, files, streams, watch, flush };
}
