// Real Connection and its real skill/version gates; no native socket or daemon.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createSkillsRuntimeFixture,
  workspaceRoot,
  dataRoot,
} from "./fixtures/skills-runtime-loader.mjs";

const name = "rpc-proof";
const inputFor = (page, enabled) => {
  const row = page.data.find(
    (item) => item.kind === "skill" && item.name === name && item.scope === "project",
  );
  return { workspaceRoot, name, recordId: row.recordId, version: page.version, enabled };
};
const reached = (gate, promise) =>
  Promise.race([
    gate.promise,
    promise.then(
      () => assert.fail("original operation missed gate"),
      (error) => {
        throw error;
      },
    ),
  ]);

test(
  "DDD22 S3: actual Connection retains old contracts and routes 0.7 owned operations",
  { timeout: 20_000 },
  async () => {
    const h = await createSkillsRuntimeFixture();
    let primary;
    try {
      const file = h.fs.addSkill(
        "project",
        name,
        `---\nname: ${name}\ndescription: RPC proof\n---\nbody\n`,
      );
      const provider = h.service(
        new h.provider.ScoutSkills(
          { enabled: true, implicit: false, maxActive: 4, disabled: [] },
          {
            readResources: h.owner(),
            signal: new AbortController().signal,
            dataDirectory: dataRoot,
          },
        ),
      );
      const { acceptConnection } = await h.load("packages/api/src/connection.ts"),
        protocol = await h.load("packages/api/src/protocol.ts");
      const wire = h.connectionPorts.runtime(provider);
      const start = async (version, runtime = wire.owner) => {
        const socket = h.connectionPorts.socket();
        acceptConnection(socket, "fixture-instance", {
          bus: {},
          modelClient: {},
          scoutRuntime: runtime,
          taskQueries: wire.queries,
        });
        const init = await socket.request("daemon/initialize", { protocolVersion: version });
        assert.ok(init.result, JSON.stringify(init));
        return { socket, init: init.result };
      };
      const schemas = [
        "initializeResponseSchema",
        "initializeV2ResponseSchema",
        "initializeV3ResponseSchema",
        "initializeV4ResponseSchema",
        "initializeV5ResponseSchema",
        "initializeV6ResponseSchema",
        "initializeV7ResponseSchema",
      ];
      for (let index = 0; index < 7; index++) {
        const version = `0.${index + 1}`,
          { socket, init } = await start(version);
        assert.equal(protocol[schemas[index]].safeParse(init).success, true, version);
        assert.equal(init.protocolVersion, version);
        assert.equal(init.capabilities.includes("skills/catalog"), version === "0.7");
        assert.equal(init.capabilities.includes("skills/set"), version === "0.7");
        assert.ok(
          init.capabilities.includes("skills/list") && init.capabilities.includes("skills/toggle"),
        );
        const legacy = await socket.request("skills/list", { workspaceRoot });
        assert.equal(protocol.skillsListResponseSchema.safeParse(legacy.result).success, true);
        assert.deepEqual(Object.keys(legacy.result), ["skills"]);
        assert.ok(
          legacy.result.skills.every(
            (row) => Object.keys(row).sort().join() === "description,enabled,name,scope",
          ),
        );
        if (version !== "0.7")
          assert.equal(
            (await socket.request("skills/catalog", { workspaceRoot })).error.code,
            -32601,
          );
        socket.destroy();
      }
      const absent = { ...wire.owner, setSkill: undefined };
      const unavailable = await start("0.7", absent);
      assert.equal(
        unavailable.init.capabilities.some((method) => method.startsWith("skills/")),
        false,
      );
      assert.equal(
        (await unavailable.socket.request("skills/list", { workspaceRoot })).error.code,
        -32601,
      );
      unavailable.socket.destroy();
      const failingRuntime = {
        ...wire.owner,
        async catalogSkills(input) {
          await provider.catalogSkills(input);
          throw h.error("界".repeat(23000));
        },
      };
      const oversizedFailure = (await start("0.7", failingRuntime)).socket;
      const boundedError = await oversizedFailure.request("skills/catalog", { workspaceRoot });
      assert.equal(boundedError.error.code, -32603);
      assert.match(boundedError.error.message, /超过传输预算/);
      assert.ok(Buffer.byteLength(JSON.stringify(boundedError) + "\n") < 64 * 1024);
      oversizedFailure.destroy();

      const { socket, init } = await start("0.7");
      for (const capability of [
        "session/history",
        "session/resume-cwd",
        "memory/catalog",
        "memory/read",
        "session/send-submission",
        "session/taskAccepted",
        "scheduler/status",
        "task/inspect",
        "task/evidence",
      ])
        assert.ok(init.capabilities.includes(capability));
      assert.deepEqual((await socket.request("session/catalog", {})).result, { data: [] });
      assert.equal(
        (await socket.request("session/resume", { sessionId: "session", cwd: workspaceRoot }))
          .result.sessionId,
        "session",
      );
      assert.equal(
        (await socket.request("memory/catalog", { scope: "user" })).result.currentScope,
        "user",
      );
      assert.equal((await socket.request("scheduler/status", {})).result.fixture, "query reached");
      const submissionId = "11111111-1111-4111-8111-111111111111";
      assert.equal(
        (
          await socket.request("session/send", {
            sessionId: "session",
            text: "ordinary question",
            submissionId,
          })
        ).result.status,
        "completed",
      );
      assert.ok(
        socket.frames.some(
          (frame) =>
            frame.method === "session/taskAccepted" && frame.params.submissionId === submissionId,
        ),
      );
      assert.deepEqual(
        wire.calls.map((row) => row[0]),
        ["history", "resume", "memory", "query", "submission"],
      );

      const catalog = (await socket.request("skills/catalog", { workspaceRoot, limit: 1 })).result;
      assert.equal(catalog.data.length, 1);
      assert.ok(catalog.nextCursor);
      const io = h.fs.events.length;
      assert.equal(
        (await socket.request("skills/catalog", { workspaceRoot }, "x".repeat(1023))).error.code,
        -32602,
      );
      assert.equal(
        (await socket.request("skills/list", { workspaceRoot, extra: true })).error.code,
        -32602,
      );
      assert.equal(h.fs.events.length, io, "id and malformed payload rejected before source IO");
      assert.equal(
        (await socket.request("skills/toggle", { name, enabled: false })).result.ok,
        false,
        "catalog is not legacy selection authority",
      );
      const all = (await socket.request("skills/catalog", { workspaceRoot, limit: 50 })).result;
      assert.equal((await socket.request("skills/set", inputFor(all, false))).result.ok, true);
      assert.equal((await socket.request("skills/set", inputFor(all, true))).error.code, -32603);

      // write(false) is backpressure, not failed delivery; completion owns selection publication.
      socket.backpressured = true;
      await socket.request("skills/list", { workspaceRoot });
      assert.equal(
        (await socket.request("skills/toggle", { name, enabled: true })).result.ok,
        true,
      );
      socket.backpressured = false;
      const another = (await start("0.1")).socket;
      assert.equal(
        (await another.request("skills/toggle", { name, enabled: false })).result.ok,
        false,
        "selection cannot cross connections",
      );
      socket.holdCallbacks = true;
      await socket.request("skills/list", { workspaceRoot });
      assert.equal(
        (await socket.request("skills/toggle", { name, enabled: false })).result.ok,
        false,
        "before original write callback no confirmed list",
      );
      socket.flushWrites();
      socket.holdCallbacks = false;

      // Late older list completion must not overwrite the latest confirmed same-connection view.
      const entered = h.gate(),
        release = h.gate();
      let first = true;
      const realList = wire.owner.listSkillsView;
      wire.owner.listSkillsView = async (root) => {
        const view = await realList(root);
        if (first) {
          first = false;
          entered.release();
          await release.promise;
        }
        return view;
      };
      const oldList = h.own(socket.request("skills/list", { workspaceRoot }));
      await reached(entered, oldList);
      const now = await provider.catalogSkills({ workspaceRoot, limit: 50 });
      await provider.setSkill(inputFor(now, false));
      await socket.request("skills/list", { workspaceRoot });
      release.release();
      await oldList;
      assert.equal(
        (await socket.request("skills/toggle", { name, enabled: true })).result.ok,
        true,
      );
      wire.owner.listSkillsView = realList;

      // An accepted set retains its response after read EOF; no native socket half-close runs.
      const eof = (await start("0.7")).socket;
      const eofView = (await eof.request("skills/catalog", { workspaceRoot, limit: 50 })).result;
      const reading = h.gate(),
        allowRead = h.gate();
      let paused = false;
      h.fs.onIO(async (event) => {
        if (!paused && event.op === "file.read" && event.path === file) {
          paused = true;
          reading.release();
          await allowRead.promise;
        }
      });
      const accepted = h.own(eof.request("skills/set", inputFor(eofView, false)));
      await reached(reading, accepted);
      eof.emit("end");
      allowRead.release();
      assert.equal((await accepted).result.ok, true);
      h.fs.onIO(undefined);
      assert.equal(provider.executionConfig.disabled.includes(name), true);
      assert.equal(eof.frames.filter((frame) => frame.result?.ok === true).length, 1);
      // Promise continuation occurs before drain finally; settle by observing original close.
      if (!eof.destroyed) await new Promise((resolve) => eof.once("close", resolve));
      for (const current of [socket, another]) current.destroy();
      for (const suffix of [
        "connection.ts",
        "connection-drain.ts",
        "skills-rpc.ts",
        "session-send-rpc.ts",
        "task-query-rpc.ts",
        "history-rpc.ts",
        "memory-rpc.ts",
      ])
        assert.ok([...h.state.loaded].some((value) => value.endsWith(`/api/src/${suffix}`)));
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      try {
        await h.close();
      } catch (cleanup) {
        if (primary)
          throw new AggregateError(
            [primary, cleanup],
            "assertion and connection settlement failed",
            { cause: primary },
          );
        throw cleanup;
      }
    }
  },
);
