import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  withImageSubmissionRuntime,
  diagnosticImageSubmissionError,
} from "./fixtures/image-submission-loader.mjs";
import { createImageSubmissionPeer } from "./fixtures/image-submission-peer.mjs";
import { modelConfig, sizedPng, tinyImages } from "./fixtures/image-runtime-data.mjs";

const uuid = (index) => "00000000-0000-4000-8000-" + index.toString(16).padStart(12, "0");
const input = (index = 1) => ({
  sessionId: "original-session",
  submissionId: uuid(index),
  intent: "parallel",
  text: "ordinary 图文 🐜".repeat(128),
  images: [
    { ...sizedPng(60 * 1024), detail: "original" },
    { ...tinyImages[1], detail: "low" },
  ].map(({ type, ...image }) => image),
});
const receipt = (request) => ({
  version: 1,
  status: "accepted",
  sessionId: request.sessionId,
  submissionId: request.submissionId,
  taskId: "original-task",
  rootTaskId: "original-task",
  createdAt: 1,
});
const completed = (request) => ({
  status: "completed",
  reply: "original complete reply 🐜",
  receipt: receipt(request),
});
const plain = (value) => JSON.parse(JSON.stringify(value));
const genuine = (error) => error?.name !== "AssertionError";

test(
  "DDD26 C1: original upload pool ownership and bounded byte contracts",
  { timeout: 12000 },
  async (t) => {
    await withImageSubmissionRuntime(async (f) => {
      const { pool } = await createImageSubmissionPeer(f);
      const bytes = Buffer.from(JSON.stringify(input())),
        hash = createHash("sha256").update(bytes).digest("hex");
      const open = pool.open(
        "owner",
        f.clone({
          sessionId: "original-session",
          submissionId: uuid(1),
          bytes: bytes.length,
          sha256: hash,
        }),
      );
      assert.throws(
        () =>
          pool.open(
            "owner",
            f.clone({
              sessionId: "original-session",
              submissionId: uuid(2),
              bytes: 1,
              sha256: "0".repeat(64),
            }),
          ),
        genuine,
      );
      assert.throws(
        () =>
          pool.append(
            "foreign-owner",
            f.clone({ transferId: open.transferId, offset: 0, dataB64: "AA==" }),
          ),
        genuine,
      );
      assert.equal(
        pool.retainedBytes,
        bytes.length,
        "another owner cannot discard the original draft",
      );
      for (let offset = 0; offset < bytes.length; offset += 32768) {
        const end = Math.min(offset + 32768, bytes.length);
        const ack = pool.append(
          "owner",
          f.clone({
            transferId: open.transferId,
            offset,
            dataB64: bytes.subarray(offset, end).toString("base64"),
          }),
        );
        assert.equal(ack.offset, end);
        assert.equal(ack.transferId, open.transferId);
      }
      assert.deepEqual(
        plain(
          pool.take(
            "owner",
            f.clone({
              sessionId: "original-session",
              submissionId: uuid(1),
              transferId: open.transferId,
            }),
          ),
        ),
        input(),
      );
      assert.equal(pool.retainedBytes, 0);
      for (const [owner, value, badOffset] of [
        ["canonical", "AB==", 0],
        ["offset", "AA==", 1],
      ]) {
        const draft = pool.open(
          owner,
          f.clone({
            sessionId: "original-session",
            submissionId: uuid(1),
            bytes: 1,
            sha256: "0".repeat(64),
          }),
        );
        assert.throws(
          () =>
            pool.append(
              owner,
              f.clone({ transferId: draft.transferId, offset: badOffset, dataB64: value }),
            ),
          genuine,
        );
        assert.equal(pool.retainedBytes, 0);
      }
      const corrupted = Buffer.from([255]),
        bad = pool.open(
          "utf8",
          f.clone({
            sessionId: "original-session",
            submissionId: uuid(1),
            bytes: 1,
            sha256: createHash("sha256").update(corrupted).digest("hex"),
          }),
        );
      pool.append(
        "utf8",
        f.clone({ transferId: bad.transferId, offset: 0, dataB64: corrupted.toString("base64") }),
      );
      assert.throws(
        () =>
          pool.take(
            "utf8",
            f.clone({
              sessionId: "original-session",
              submissionId: uuid(1),
              transferId: bad.transferId,
            }),
          ),
        genuine,
      );
      assert.equal(pool.retainedBytes, 0);
      const expire = pool.open(
        "expiry",
        f.clone({
          sessionId: "original-session",
          submissionId: uuid(1),
          bytes: 1,
          sha256: "0".repeat(64),
        }),
      );
      await f.ports.advance(120000);
      assert.equal(pool.retainedBytes, 0);
      assert.throws(
        () => pool.closeInput("expiry", f.clone({ transferId: expire.transferId })),
        genuine,
      );
      const first = pool.open(
        "capacity1",
        f.clone({
          sessionId: "original-session",
          submissionId: uuid(1),
          bytes: 32 * 1024 * 1024,
          sha256: "0".repeat(64),
        }),
      );
      const second = pool.open(
        "capacity2",
        f.clone({
          sessionId: "original-session",
          submissionId: uuid(2),
          bytes: 32 * 1024 * 1024,
          sha256: "0".repeat(64),
        }),
      );
      assert.equal(pool.retainedBytes, 64 * 1024 * 1024);
      assert.throws(
        () =>
          pool.open(
            "over-capacity",
            f.clone({
              sessionId: "original-session",
              submissionId: uuid(3),
              bytes: 1,
              sha256: "0".repeat(64),
            }),
          ),
        genuine,
      );
      pool.closeInput("capacity1", f.clone({ transferId: first.transferId }));
      pool.closeInput("capacity2", f.clone({ transferId: second.transferId }));
      const drafts = [];
      for (let index = 0; index < 64; index++)
        drafts.push(
          pool.open(
            "draft-" + index,
            f.clone({
              sessionId: "original-session",
              submissionId: uuid(index + 1),
              bytes: 1,
              sha256: "0".repeat(64),
            }),
          ),
        );
      assert.throws(
        () =>
          pool.open(
            "draft-overflow",
            f.clone({
              sessionId: "original-session",
              submissionId: uuid(1),
              bytes: 1,
              sha256: "0".repeat(64),
            }),
          ),
        genuine,
      );
      for (let index = 0; index < drafts.length; index++)
        pool.closeInput("draft-" + index, f.clone({ transferId: drafts[index].transferId }));
      assert.equal(pool.retainedBytes, 0);
    }).catch((error) => diagnosticImageSubmissionError(t, error));
  },
);

test(
  "DDD26 C2: actual shared client complete text images and ordered upload",
  { timeout: 12000 },
  async (t) => {
    await withImageSubmissionRuntime(async (f) => {
      const service = await createImageSubmissionPeer(f),
        peer = service.connect();
      const { createSessionImageClient } = await f.load("packages/api/src/session-image-client.ts");
      const request = input(),
        original = JSON.stringify(request),
        accepted = [];
      service.planSubmission({ receipt: receipt(request), result: completed(request) });
      const client = createSessionImageClient(peer.connection),
        result = await client.send(
          f.clone(request),
          f.ports.guard((value) => accepted.push(value)),
        );
      assert.deepEqual(plain(result), completed(request));
      assert.equal(JSON.stringify(request), original);
      assert.equal(service.submissions.length, 1);
      assert.equal(service.submissions[0].sessionId, request.sessionId);
      assert.equal(service.submissions[0].text, request.text);
      assert.equal(service.submissions[0].options.intent, "parallel");
      assert.equal(service.submissions[0].options.submissionId, request.submissionId);
      assert.deepEqual(plain(service.submissions[0].options.images), request.images);
      assert.ok(
        accepted.length >= 1 && accepted.every((value) => value.taskId === "original-task"),
      );
      const append = service.calls.filter((call) => call.method === "session/input/append");
      assert.ok(append.length >= 3);
      const restored = Buffer.concat(
        append.map((call) => Buffer.from(call.params.dataB64, "base64")),
      );
      assert.deepEqual(JSON.parse(restored.toString("utf8")), request);
      let offset = 0;
      for (const call of append) {
        assert.equal(call.params.offset, offset);
        assert.equal(call.timeout, 30000);
        assert.ok(call.frameBytes <= 65536);
        offset += Buffer.from(call.params.dataB64, "base64").length;
      }
      const final = service.calls.filter((call) => call.method === "session/send");
      assert.equal(final.length, 1);
      assert.deepEqual(Object.keys(final[0].params).sort(), [
        "sessionId",
        "submissionId",
        "transferId",
      ]);
      assert.equal(
        service.calls[0].params.sha256,
        createHash("sha256").update(restored).digest("hex"),
      );
      assert.equal(service.pool.retainedBytes, 0);
      assert.equal(peer.peer.observers, 0);
    }).catch((error) => diagnosticImageSubmissionError(t, error));
  },
);

test(
  "DDD26 C3: actual API UI SDK TUI factories and old-version refusal",
  { timeout: 12000 },
  async (t) => {
    await withImageSubmissionRuntime(async (f) => {
      const service = await createImageSubmissionPeer(f),
        peer = service.connect();
      const api = await f.load("packages/api/src/session-image-client.ts");
      const ui = await f.load("packages/ui/src/index.ts"),
        sdk = await f.load("packages/sdk/src/index.ts");
      assert.equal(ui.createSessionImageClient, api.createSessionImageClient);
      assert.equal(sdk.createSessionImageClient, api.createSessionImageClient);
      assert.equal(ui.SessionImageClientError, api.SessionImageClientError);
      assert.equal(sdk.SessionImageClientError, api.SessionImageClientError);
      const { sendSessionSubmission } = await f.load("packages/cli/src/tui/connection-session.ts");
      const request = input(2),
        accepted = [];
      service.planSubmission({ receipt: receipt(request), result: completed(request) });
      const response = await sendSessionSubmission(
        peer.tui,
        f.clone(request),
        () => peer.peer.current,
        f.ports.guard((value) => accepted.push(value)),
        true,
      );
      assert.deepEqual(plain(response), completed(request));
      assert.equal(service.submissions.length, 1);
      assert.deepEqual(plain(service.submissions[0].options.images), request.images);
      assert.ok(
        accepted.length >= 1 &&
          accepted.every((value) => value.submissionId === request.submissionId),
      );
      assert.equal(peer.peer.observers, 0);

      const old = service.connect({ version: "0.9" }),
        before = service.calls.length;
      await assert.rejects(
        api.createSessionImageClient(old.connection).send(f.clone(input(3))),
        (error) =>
          error instanceof api.SessionImageClientError &&
          error.kind === "not_sent" &&
          error.receipt === undefined,
      );
      assert.equal(service.calls.length, before, "old capability is rejected before any image RPC");
      await assert.rejects(
        old.connection.call(
          "session/input/open",
          f.clone({
            sessionId: "original-session",
            submissionId: uuid(3),
            bytes: 1,
            sha256: "0".repeat(64),
          }),
          30000,
        ),
        (error) => genuine(error) && error.rpcCode === -32601,
      );
      assert.equal(service.pool.retainedBytes, 0, "old original route cannot retain an upload");
      const missing = service.connect({ runtimeMissing: true });
      assert.equal(missing.input.supported, false);
      await assert.rejects(
        api.createSessionImageClient(missing.connection).send(f.clone(input(4))),
        (error) => error.kind === "not_sent" && error.receipt === undefined,
      );
      assert.equal(
        service.submissions.length,
        1,
        "a capability without the original owner cannot submit",
      );

      const textOnly = {
        sessionId: "original-session",
        submissionId: uuid(5),
        text: "ordinary text on original 0.9",
        intent: "message",
      };
      service.planSubmission({ receipt: receipt(textOnly), result: completed(textOnly) });
      const plainStart = service.calls.length;
      assert.deepEqual(
        plain(await sendSessionSubmission(old.tui, f.clone(textOnly), () => old.peer.current)),
        completed(textOnly),
      );
      assert.deepEqual(
        service.calls.slice(plainStart).map((call) => call.method),
        ["session/send"],
      );
      assert.equal(old.peer.observers, 0);
    }).catch((error) => diagnosticImageSubmissionError(t, error));
  },
);

test(
  "DDD26 C4: original before-send failures close only the original draft",
  { timeout: 12000 },
  async (t) => {
    await withImageSubmissionRuntime(async (f) => {
      const service = await createImageSubmissionPeer(f);
      const { createSessionImageClient, SessionImageClientError } = await f.load(
        "packages/api/src/session-image-client.ts",
      );
      const broken = service.connect(),
        io = f.error("EIO", "original upload write"),
        close = f.error("ECLOSE", "original upload close");
      broken.planFault("session/input/append", { before: true, error: io });
      broken.planFault("session/input/close", { before: true, error: close });
      let failure;
      try {
        await createSessionImageClient(broken.connection).send(f.clone(input(6)));
      } catch (error) {
        failure = error;
      }
      assert.ok(failure instanceof SessionImageClientError);
      assert.equal(failure.kind, "not_sent");
      assert.equal(failure.receipt, undefined);
      assert.equal(failure.cause.errors[0], io);
      assert.equal(failure.cause.errors[1], close);
      assert.equal(service.calls.filter((call) => call.method === "session/send").length, 0);
      assert.ok(
        service.pool.retainedBytes > 0,
        "failed close retains the original draft until the same transport closes",
      );
      assert.equal(broken.peer.observers, 0);
      broken.close();
      assert.equal(service.pool.retainedBytes, 0);

      const zero = service.connect(),
        zeroWrite = f.error("ENOT_SENT", "original final frame wrote zero bytes");
      zero.planFault("session/send", { before: true, zeroWrite: true, error: zeroWrite });
      await assert.rejects(
        createSessionImageClient(zero.connection).send(f.clone(input(7))),
        (error) =>
          error.kind === "not_sent" && error.cause === zeroWrite && error.acquired === undefined,
      );
      assert.equal(service.submissions.length, 0);
      const final = service.calls.filter(
        (call) => call.ownerId === zero.peer.ownerId && call.method === "session/send",
      );
      assert.equal(final.length, 1);
      assert.equal(final[0].dispatched, false);
      assert.equal(
        service.calls.filter(
          (call) => call.ownerId === zero.peer.ownerId && call.method === "session/input/close",
        ).length,
        1,
      );
      assert.equal(service.pool.retainedBytes, 0);

      const changed = service.connect();
      changed.planFault("session/input/append", {
        transform: (ack) => ({ ...ack, offset: ack.offset + 1 }),
      });
      await assert.rejects(
        createSessionImageClient(changed.connection).send(f.clone(input(8))),
        (error) => error.kind === "not_sent" && error.receipt === undefined,
      );
      assert.equal(
        service.calls.filter(
          (call) => call.ownerId === changed.peer.ownerId && call.method === "session/send",
        ).length,
        0,
      );
      assert.equal(service.pool.retainedBytes, 0);
      assert.equal(changed.peer.observers, 0);
    }).catch((error) => diagnosticImageSubmissionError(t, error));
  },
);

test(
  "DDD26 C5: accepted disconnect and foreign final receipt have zero replay",
  { timeout: 12000 },
  async (t) => {
    await withImageSubmissionRuntime(async (f) => {
      const service = await createImageSubmissionPeer(f);
      const { createSessionImageClient } = await f.load("packages/api/src/session-image-client.ts");
      const peer = service.connect(),
        request = input(9),
        gate = f.ports.defer(),
        accepted = [];
      service.planSubmission({ gate, receipt: receipt(request), result: completed(request) });
      const sending = f.ports.ownPromise(
        createSessionImageClient(peer.connection).send(
          f.clone(request),
          f.ports.guard((value) => accepted.push(value)),
        ),
        "original accepted submission awaits its same service",
      );
      const outcome = sending.then(
        () => assert.fail("closed transport claimed final confirmation"),
        (error) => error,
      );
      await f.until(
        () => service.submissions.length === 1 && accepted.length === 1,
        "original accepted receipt before disconnect",
      );
      assert.equal(service.submissions[0].completed, false);
      assert.equal(service.pool.retainedBytes, 0);
      peer.close();
      const interrupted = await outcome;
      assert.equal(interrupted.kind, "unknown");
      assert.deepEqual(plain(interrupted.receipt), receipt(request));
      assert.equal(interrupted.acquired, undefined);
      assert.equal(service.submissions[0].completed, false);
      gate.resolve();
      await f.until(
        () => service.submissions[0].completed,
        "same accepted business settles after transport closes",
      );
      assert.equal(
        service.calls.filter(
          (call) => call.ownerId === peer.peer.ownerId && call.method === "session/send",
        ).length,
        1,
      );
      assert.equal(
        service.calls.filter(
          (call) => call.ownerId === peer.peer.ownerId && call.method === "session/input/close",
        ).length,
        0,
      );
      assert.equal(peer.peer.observers, 0);

      const foreign = service.connect(),
        original = input(10);
      service.planSubmission({ receipt: receipt(original), result: completed(original) });
      foreign.planFault("session/send", { replace: completed(input(11)) });
      await assert.rejects(
        createSessionImageClient(foreign.connection).send(f.clone(original)),
        (error) =>
          error.kind === "unknown" &&
          error.acquired === undefined &&
          error.receipt.submissionId === original.submissionId,
      );
      assert.equal(
        service.calls.filter(
          (call) => call.ownerId === foreign.peer.ownerId && call.method === "session/send",
        ).length,
        1,
      );
      assert.equal(service.submissions.length, 2);
      assert.equal(service.pool.retainedBytes, 0);
      assert.equal(foreign.peer.observers, 0);
    }).catch((error) => diagnosticImageSubmissionError(t, error));
  },
);

for (const [index, wire] of ["chat", "responses", "anthropic"].entries())
  test(
    "DDD26 C" + (index + 6) + ": actual safe MCP image references and " + wire + " request copies",
    { timeout: 12000 },
    async (t) => {
      await withImageSubmissionRuntime(async (f) => {
        const { ImageFiles } = await f.load("packages/core/src/ant/image-files.ts");
        const { buildMcpAudit, attachMcpAudit, readMcpAudit } = await f.load(
          "packages/core/src/ant/mcp-audit.ts",
        );
        const { createMcpProjection } = await f.load("packages/core/src/mcp/redaction.ts");
        const { storeMcpImageRefs } = await f.load("packages/core/src/ant/mcp-image-history.ts");
        const { recordOf } = await f.load("packages/core/src/ant/history-record.ts");
        const { hydrateImageMessages } = await f.load("packages/core/src/ant/image-history.ts");
        const { ModelClient } = await f.load("packages/core/src/model/client.ts");
        const owner = { files: f.ownImageOwner(new ImageFiles()), scope: {} };
        f.files.seed("/image-session/history", Buffer.alloc(0), "directory");
        const raw = f.clone({
          content: [
            { type: "text", text: "original image result" },
            { type: "image", data: tinyImages[0].dataB64, mimeType: tinyImages[0].mime },
            { type: "image", data: tinyImages[1].dataB64, mimeType: tinyImages[1].mime },
          ],
          structuredContent: { ordinary: "original structured result" },
          isError: false,
        });
        const beforeRaw = JSON.stringify(raw);
        const acquired = buildMcpAudit({
          callId: "call-image",
          taskId: "original-task",
          identity: {
            actionId: "original-action",
            agentId: "original-agent",
            generation: 3,
            fingerprint: "original-fingerprint",
          },
          selection: {
            server: "ordinary",
            rawTool: "image",
            connectionId: "original-connection",
            catalogRevision: "original-revision",
            schemaEpoch: 7,
          },
          result: {
            output: "original image result",
            outcome: "unknown",
            requestId: 71,
            outputValidation: "invalid",
            rawResult: raw,
            result: {
              rawResult: raw,
              content: raw.content,
              structuredContent: raw.structuredContent,
              isError: false,
            },
          },
          projection: createMcpProjection(),
          modelName: "mcp__ordinary__image",
        });
        const message = {
          role: "tool",
          toolCallId: "call-image",
          name: "mcp__ordinary__image",
          content: acquired.output,
        };
        attachMcpAudit(message, acquired.mcpAudit);
        const originalAudit = readMcpAudit(message);
        assert.equal(originalAudit.outcome, "unknown");
        assert.equal(originalAudit.requestId, 71);
        assert.equal(originalAudit.outputValidation, "invalid");
        assert.throws(
          () => recordOf(message, "assistant", { id: "before-refs", createdAt: 1 }),
          genuine,
          "the first raw append cannot persist unconfirmed inline pixels",
        );
        f.files.planOpen();
        f.files.planOpen();
        const capture = f.ports.ownPromise(
          storeMcpImageRefs(message, "tool-source", "/image-session/history", owner),
          "same original MCP image capture",
        );
        assert.equal(
          storeMcpImageRefs(message, "tool-source", "/image-session/history", owner),
          capture,
        );
        await capture;
        assert.equal(f.files.handles.length, 2, "the same result captures each attachment once");
        assert.equal(readMcpAudit(message), originalAudit);
        assert.equal(JSON.stringify(raw), beforeRaw);
        assert.equal(message.toolCallId, "call-image");
        assert.equal(message.content, acquired.output);
        const rawRecord = recordOf(message, "assistant", { id: "original-record", createdAt: 2 });
        assert.equal(rawRecord.mcpAudit.requestId, 71);
        assert.equal(rawRecord.mcpAudit.outcome, "unknown");
        assert.equal(rawRecord.mcpAudit.outputValidation, "invalid");
        assert.equal(rawRecord.mcpAudit.response.content[1].data.type, "imageRef");
        assert.equal(JSON.stringify(rawRecord).includes(tinyImages[0].dataB64), false);
        assert.deepEqual(plain(rawRecord.mcpAudit.response.structuredContent), {
          ordinary: "original structured result",
        });
        const assistant = {
          role: "assistant",
          content: "",
          toolCalls: [
            { callId: "call-image", name: "mcp__ordinary__image", arguments: "{}" },
            { callId: "call-second", name: "mcp__ordinary__text", arguments: "{}" },
          ],
        };
        const second = {
          role: "tool",
          toolCallId: "call-second",
          name: "mcp__ordinary__text",
          content: "second original tool result",
        };
        const selected = [assistant, message, second],
          originalSelected = JSON.stringify(selected);
        f.files.planOpen();
        f.files.planOpen();
        const requestMessages = await hydrateImageMessages(
          selected,
          "resumed-session",
          "/image-session/history",
          owner,
        );
        assert.equal(JSON.stringify(selected), originalSelected);
        assert.equal(readMcpAudit(message), originalAudit);
        assert.equal(requestMessages[1].contentParts, undefined);
        assert.deepEqual(plain(requestMessages[1].images), [tinyImages[0], tinyImages[1]]);
        assert.equal(requestMessages[1].content, message.content);
        assert.equal(requestMessages[2], second);
        f.ports.setConfig(modelConfig());
        const client = new ModelClient({
            configFile: f.ports.configPath,
            fetchImpl: f.ports.fetch,
          }),
          bound = await client.bind(wire);
        const adapter = client.adapterFor(bound),
          request = { messages: requestMessages, tools: [] };
        await adapter.complete(bound, request);
        for await (const event of adapter.stream(bound, request))
          assert.notEqual(event.kind === "finish" ? event.reason : undefined, "error");
        assert.equal(f.ports.image.requests.length, 2);
        for (const sent of f.ports.image.requests) {
          const rows = wire === "responses" ? sent.body.input : sent.body.messages;
          const toolStart = wire === "responses" ? 2 : 1;
          assert.equal(
            rows.length,
            toolStart + 3,
            "one wire-only image supplement follows the complete original tool-result batch",
          );
          if (wire === "responses") {
            assert.deepEqual(
              rows.slice(0, 2).map((row) => row.type),
              ["function_call", "function_call"],
            );
            assert.deepEqual(
              rows.slice(0, 2).map((row) => row.call_id),
              ["call-image", "call-second"],
            );
            assert.deepEqual(
              rows.slice(2, 4).map((row) => row.type),
              ["function_call_output", "function_call_output"],
            );
          }
          const ids =
            wire === "chat"
              ? rows.slice(toolStart, toolStart + 2).map((row) => row.tool_call_id)
              : wire === "responses"
                ? rows.slice(toolStart, toolStart + 2).map((row) => row.call_id)
                : rows.slice(toolStart, toolStart + 2).map((row) => row.content[0].tool_use_id);
          assert.deepEqual(ids, ["call-image", "call-second"]);
          const bridge = rows[toolStart + 2];
          assert.equal(bridge.role, "user");
          assert.match(bridge.content[0].text, /call-image/);
          assert.match(bridge.content[0].text, /非用户新任务/);
          const images = bridge.content.slice(1);
          assert.equal(images.length, 2);
          for (let index = 0; index < images.length; index++) {
            const encoded =
              wire === "chat"
                ? images[index].image_url.url
                : wire === "responses"
                  ? images[index].image_url
                  : images[index].source.data;
            assert.equal(
              encoded,
              wire === "anthropic"
                ? tinyImages[index].dataB64
                : "data:" + tinyImages[index].mime + ";base64," + tinyImages[index].dataB64,
            );
          }
          assert.equal(JSON.stringify(rows).includes("contentParts"), false);
        }
        f.ports.setConfig(modelConfig([]));
        const blocked = new ModelClient({
            configFile: f.ports.configPath,
            fetchImpl: f.ports.fetch,
          }),
          noVision = await blocked.bind(wire);
        await assert.rejects(blocked.adapterFor(noVision).complete(noVision, request), genuine);
        assert.equal(
          f.ports.image.requests.length,
          2,
          "unknown vision capability cannot send selected tool pixels",
        );
        assert.equal(JSON.stringify(selected), originalSelected);
        assert.equal(JSON.stringify(raw), beforeRaw);
        assert.equal(
          f.files.handles.length,
          4,
          "wire serialization does not recapture or reread original attachments",
        );
      }).catch((error) => diagnosticImageSubmissionError(t, error));
    },
  );
