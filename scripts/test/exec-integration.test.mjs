import assert from "node:assert/strict";
import test from "node:test";
import { withExecIntegration } from "./fixtures/exec-integration-loader.mjs";
import { assembleExecIntegration } from "./fixtures/exec-integration-host.mjs";

const cwd = "/exec-integration/project";
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
async function until(f, condition, label) {
  for (let count = 0; count < 4096 && !condition(); count++) await Promise.resolve();
  f.ports.guard(() => assert.ok(condition(), label))();
}
function request(f, extra = {}) {
  return {
    submissionId: f.ports.randomUUID(),
    cwd,
    text: "Explain this ordinary note.",
    skipGitRepoCheck: true,
    ...extra,
  };
}
async function connect(f) {
  const { connectExecClient } = await f.load("packages/api/src/exec-ipc.ts");
  const connection = await f.ports.wait(
    connectExecClient({ dataDirectory: "/exec-integration/state" }),
    "actual exec IPC initialize",
  );
  f.ports.ownOwner(
    connection,
    connection.close,
    () => undefined,
    "same accepted exec client socket",
  );
  return connection;
}
function runObserved(f, connection, input) {
  let receipt, outcome;
  const promise = f.ports.ownJob(
    connection.client.run(input, {
      onAccepted: f.ports.guard((value) => {
        receipt = value;
      }),
    }),
    "actual typed exec run",
  );
  void promise.then(
    (value) => {
      outcome = { value };
    },
    (error) => {
      outcome = { error };
    },
  );
  return {
    promise,
    get receipt() {
      return receipt;
    },
    get outcome() {
      return outcome;
    },
  };
}
async function originalTurn(f, operation) {
  await until(
    f,
    () =>
      operation.outcome?.error !== undefined ||
      (operation.receipt !== undefined &&
        f.host.runtime.sessions.get(operation.receipt.sessionId)?.execution !== undefined),
    "original accepted Session execution",
  );
  if (operation.outcome?.error !== undefined) throw operation.outcome.error;
  const entry = f.host.runtime.sessions.get(operation.receipt.sessionId);
  const { WorkerAnt } = await f.load("packages/core/src/ant/worker.ts");
  const { ExecutionLease } = await f.load("packages/core/src/ant/execution-lease.ts");
  assert.ok(entry.scout instanceof WorkerAnt);
  assert.ok(entry.execution instanceof ExecutionLease);
  return { entry, execution: entry.execution };
}

// B: actual wire, original Session/Worker/Bus effects and physical ownership.
test(
  "DDD24 B: original daemon Session, effects, capture and owner tails",
  { timeout: 12000 },
  async () => {
    await withExecIntegration(async (fixture) => {
      const f = await assembleExecIntegration(fixture);
      f.files.seed(cwd + "/note.txt", "ordinary source 雪\n");
      const connection = await connect(f);
      const gate = f.ports.defer(),
        answer = "完整答复：" + "雪😀 ordinary text\n".repeat(4096);
      f.planModel({
        reply: "",
        calls: [{ name: "read_file", arguments: '{"path":"note.txt"}' }],
        gate,
      });
      f.planModel({ reply: answer });
      const fullInput = request(f, {
        modelAlias: "alternate",
        text: "Question\n\n" + "full stdin 雪\n".repeat(1024),
        images: [{ mime: "image/png", dataB64: png.toString("base64") }],
      });
      const initialFrame = f.peer.frames.length,
        first = runObserved(f, connection, fullInput);
      const turn = await originalTurn(f, first);
      assert.equal(
        f.host.runtime.sessions.status(first.receipt.sessionId).permissionMode,
        "confirm",
      );
      assert.equal(f.host.exec.status(fullInput.submissionId).physicalClosed, false);
      assert.equal(f.host.bus.taskGet(first.receipt.taskId).task.status, "claimed");
      gate.resolve();
      const acquired = await f.ports.wait(first.promise, "full original readonly turn");
      assert.equal(acquired.reply, answer);
      assert.equal(acquired.result.status, "completed", JSON.stringify(acquired.result));
      assert.equal(acquired.result.answerCompleted, true);
      assert.equal(acquired.result.taskValidation, "not_applicable");
      assert.equal(acquired.result.physicalClosed, true);
      assert.equal(f.host.bus.taskGet(first.receipt.taskId).task.status, "completed");
      assert.equal(turn.execution.activity.readOnlyCalls, 1);
      assert.equal(turn.execution.activity.unclassifiedCalls, 0);
      assert.equal(turn.execution.activity.effects.length, 0);
      assert.equal(f.requests.length, 2);
      assert.equal(f.requests[0].model, "fixture-alternate");
      assert.ok(
        JSON.stringify(f.requests[0].messages).includes(
          JSON.stringify(fullInput.text).slice(1, -1),
        ),
      );
      assert.ok(JSON.stringify(f.requests[0].messages).includes(png.toString("base64")));
      const replyFrames = f.peer.frames
        .slice(initialFrame)
        .filter((row) => row.side === "client" && row.value.method === "exec/result/read");
      assert.ok(replyFrames.length >= 2);
      assert.deepEqual(
        replyFrames.map((row) => row.value.params.offset),
        replyFrames.map((_, index) => index * 32768),
      );
      assert.equal(
        f.peer.frames.slice(initialFrame).filter((row) => row.value.method === "exec/result/close")
          .length,
        1,
      );
      assert.equal(f.host.pool.retainedBytes, 0);
      assert.equal(
        f.host.observed.filter((event) => event.kind === "registered" && event.caste === "worker")
          .length,
        1,
      );
      assert.equal(f.host.registry.list().length, 0);

      // Both cases generate their facts through the real Worker producer. Same-generation
      // Bus acceptance cannot bypass the real completion gate for either failure class.
      for (const kind of ["failed_file", "unknown_tool"]) {
        const finalGate = f.ports.defer(),
          started = f.requests.length;
        const target = cwd + "/failed-ordinary.txt";
        if (kind === "failed_file")
          f.files.plan({
            op: "write",
            suffix: ".tmp",
            error: f.error("ordinary planned write failure", "EIO"),
          });
        f.planModel({
          reply: "",
          calls: [
            {
              name: kind === "failed_file" ? "write_file" : "ordinary_unknown_tool",
              arguments:
                kind === "failed_file"
                  ? '{"path":"failed-ordinary.txt","content":"ordinary"}'
                  : "{}",
            },
          ],
        });
        f.planModel({ reply: "Acquired ordinary reply after the tool result.", gate: finalGate });
        const input = request(f, { mode: "auto" }),
          operation = runObserved(f, connection, input);
        const original = await originalTurn(f, operation);
        await until(
          f,
          () => f.requests.length === started + 2,
          "original final model held after tool",
        );
        const generation = original.entry.session.generation;
        f.host.bus.setAcceptance(
          operation.receipt.taskId,
          original.entry.scout.id,
          generation,
          "ordinary same-generation acceptance evidence",
        );
        assert.equal(f.host.bus.taskGet(operation.receipt.taskId).task.acceptanceMet, true);
        if (kind === "failed_file") {
          assert.equal(original.execution.activity.failedEffects, 1);
          assert.ok(Array.from(original.execution.activity.effects).includes("file"));
        } else assert.equal(original.execution.activity.unclassifiedCalls, 1);
        finalGate.resolve();
        const result = await f.ports.wait(operation.promise, "original unverified effect turn");
        assert.equal(result.reply, "Acquired ordinary reply after the tool result.");
        assert.equal(result.result.answerCompleted, true);
        assert.equal(result.result.taskValidation, "unverified");
        assert.notEqual(result.result.status, "completed");
        assert.notEqual(f.host.bus.taskGet(operation.receipt.taskId).task.status, "completed");
        assert.equal(
          f.requests.length,
          started + 2,
          "early completion gate must not dispatch a review model",
        );
        assert.equal(f.files.records.has(target), false);
      }

      f.planModel({ reply: "Captured answer before the model length limit.", finish: "length" });
      const limited = await f.ports.wait(
        connection.client.run(request(f)),
        "original length capture",
      );
      assert.equal(limited.reply, "Captured answer before the model length limit.");
      assert.equal(limited.result.answerCompleted, false);
      assert.notEqual(limited.result.status, "completed");
      assert.notEqual(f.host.bus.taskGet(limited.result.receipt.taskId).task.status, "completed");

      const foreignConnection = await connect(f);
      const foreignStart = f.peer.frames.length;
      f.peer.plan({
        op: "write",
        side: "server",
        method: "exec/run",
        rewrite: f.ports.guard((frame) => ({
          ...frame,
          result: {
            ...frame.result,
            receipt: acquired.result.receipt,
            reply: acquired.result.reply,
          },
        })),
      });
      f.planModel({ reply: "Another ordinary complete answer." });
      const foreignInput = request(f),
        foreign = runObserved(f, foreignConnection, foreignInput);
      await until(f, () => foreign.outcome !== undefined, "foreign final receipt rejected");
      const { ExecClientError } = await f.load("packages/api/src/exec-client.ts");
      assert.ok(foreign.outcome.error instanceof ExecClientError);
      assert.equal(foreign.outcome.error.submissionId, foreignInput.submissionId);
      assert.equal(foreign.outcome.error.receipt.submissionId, foreignInput.submissionId);
      assert.equal(foreign.outcome.error.acquired, undefined);
      const foreignFrames = f.peer.frames
        .slice(foreignStart)
        .filter((row) => row.side === "client");
      assert.equal(
        foreignFrames.filter((row) =>
          ["exec/result/read", "exec/result/close"].includes(row.value.method),
        ).length,
        0,
      );
      assert.equal(foreignFrames.filter((row) => row.value.method === "exec/run").length, 1);
      await f.ports.wait(foreignConnection.close(), "same foreign connection closes");
      assert.equal(f.host.pool.retainedBytes, 0);

      // Close the original client while its accepted model is held; business continues.
      const disconnectedConnection = await connect(f),
        held = f.ports.defer();
      f.planModel({ reply: "Original answer after client disconnect.", gate: held });
      const detachedInput = request(f),
        detached = runObserved(f, disconnectedConnection, detachedInput);
      await originalTurn(f, detached);
      const detachStart = f.peer.frames.length;
      f.peer.pairs.at(-1).client.destroy();
      await until(f, () => detached.outcome !== undefined, "original client disconnect observed");
      assert.ok(detached.outcome.error instanceof ExecClientError);
      assert.equal(f.host.exec.status(detachedInput.submissionId).status, "running");
      assert.equal(
        f.peer.frames.slice(detachStart).filter((row) => row.value.method === "exec/cancel").length,
        0,
      );
      held.resolve();
      await until(
        f,
        () => f.host.exec.status(detachedInput.submissionId).status !== "running",
        "accepted business completes without client",
      );
      assert.equal(f.host.exec.status(detachedInput.submissionId).status, "completed");
      const beforeReplay = f.requests.length;
      const prior = await f.ports.wait(
        connection.client.run(detachedInput),
        "same UUID original receipt query",
      );
      assert.equal(prior.result.status, "unconfirmed");
      assert.equal(prior.result.receipt.taskId, detached.receipt.taskId);
      assert.equal(f.requests.length, beforeReplay, "same accepted UUID never dispatches again");

      const cancelStarted = f.requests.length;
      const cancelledGate = f.ports.defer(),
        cancelledClose = f.ports.defer();
      f.planModel({
        reply: "Held ordinary response.",
        gate: cancelledGate,
        closeGate: cancelledClose,
      });
      const cancelInput = request(f),
        cancelled = runObserved(f, connection, cancelInput);
      await originalTurn(f, cancelled);
      await until(
        f,
        () => f.requests.length === cancelStarted + 1 && f.bodies.at(-1)?.pending === true,
        "original cancelled provider read is held",
      );
      const ack = await f.ports.wait(
        connection.client.cancel(cancelInput.submissionId, "ordinary explicit user cancellation"),
        "original submission cancel acknowledgment",
      );
      assert.equal(ack.status, "cancel_requested");
      assert.equal(ack.receipt.taskId, cancelled.receipt.taskId);
      assert.equal(f.host.exec.status(cancelInput.submissionId).physicalClosed, false);
      cancelledGate.resolve();
      cancelledClose.resolve();
      const stopped = await f.ports.wait(
        cancelled.promise,
        "original cancelled turn physical close",
      );
      assert.equal(stopped.result.status, "interrupted");
      assert.equal(stopped.result.physicalClosed, true);
      const afterCancel = f.requests.length;
      assert.equal(
        (
          await f.ports.wait(
            connection.client.cancel(cancelInput.submissionId, "same original cancellation"),
            "already closed cancel",
          )
        ).status,
        "already_finished",
      );
      assert.equal(f.requests.length, afterCancel);
      assert.equal(f.host.registry.list().length, 0);
    });
  },
);

// C3: actual CLI argv/streams and original persistent/cold/ephemeral Session sources.
test(
  "DDD24 C3: actual exec CLI, fresh restore and same-source compact",
  { timeout: 12000 },
  async (t) => {
    await withExecIntegration(async (fixture) => {
      const f = await assembleExecIntegration(fixture);
      const { parseExecArgs } = await f.load("packages/cli/src/exec-arguments.ts");
      const { runExecCli, ExecCliError } = await f.load("packages/cli/src/exec.ts");
      f.files.seed(cwd + "/ordinary.png", png);
      const reply = '完整答复：雪😀\nquote " and tab\t remain complete.';
      const stdin = "complete stdin 雪\n".repeat(1024);
      f.planModel({ reply });
      const cli = f.cliProcess([
        "exec",
        "--json",
        "--model",
        "alternate",
        "--image",
        "ordinary.png",
        "--skip-git-repo-check",
        "-o",
        "answer.txt",
        "Question",
        "-",
      ]);
      const entry = f.ports.ownJob(
        f.load("packages/cli/src/index.ts"),
        "actual top-level CLI exec argv",
      );
      await until(
        f,
        () => cli.input.listenerCount("data") > 0,
        "actual explicit stdin reader attached",
      );
      cli.input.feed(Buffer.from(stdin));
      cli.input.end();
      await f.ports.wait(entry, "actual CLI full input result");
      assert.equal(cli.process.exitCode, 0);
      assert.equal(cli.process.listenerCount("SIGINT"), 0);
      const rows = cli.output
        .confirmedText()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(rows.filter((row) => row.type === "exec/receipt").length, 1);
      const finals = rows.filter((row) => row.type === "exec/result");
      assert.equal(finals.length, 1);
      assert.equal(finals[0].reply, reply);
      assert.equal(finals[0].result.status, "completed");
      assert.equal(finals[0].fileSaved, true);
      assert.equal(Object.hasOwn(finals[0], "stdoutConfirmed"), false);
      assert.equal(f.files.records.get(cwd + "/answer.txt").bytes.toString("utf8"), reply);
      assert.equal(f.requests[0].model, "fixture-alternate");
      assert.ok(
        JSON.stringify(f.requests[0].messages).includes(
          JSON.stringify("Question\n\n" + stdin).slice(1, -1),
        ),
      );
      assert.ok(JSON.stringify(f.requests[0].messages).includes(png.toString("base64")));
      assert.equal(
        f.host.observed.filter((row) => row.kind === "registered" && row.caste === "worker").length,
        1,
      );
      const originalHistory = f.files.records.get(
        "/exec-integration/state/sessions/" + finals[0].receipt.sessionId + ".jsonl",
      );
      assert.ok(originalHistory);
      const context = JSON.parse(originalHistory.bytes.toString("utf8").split("\n")[0]);
      assert.equal(context.executionOrigin, "exec");
      assert.equal(context.workspaceRoot, cwd);
      assert.ok(
        originalHistory.bytes
          .toString("utf8")
          .includes(JSON.stringify("Question\n\n" + stdin).slice(1, -1)),
      );
      assert.equal(
        originalHistory.bytes.toString("utf8").includes(png.toString("base64")),
        false,
        "real history uses its original attachment reference",
      );
      t.diagnostic(
        "DDD24 exec CLI JSONL render:\n" +
          JSON.stringify({
            type: finals[0].type,
            reply: finals[0].reply,
            outcome: finals[0].outcome,
            exitCode: finals[0].exitCode,
          }),
      );

      // Default confirm remains noninteractive: original approval denies this write.
      f.planModel({
        reply: "",
        calls: [
          { name: "write_file", arguments: '{"path":"must-not-write.txt","content":"ordinary"}' },
        ],
      });
      f.planModel({ reply: "Ordinary answer after explicit noninteractive denial." });
      const deniedCli = f.cliProcess([], { isTTY: true }),
        denyArgs = parseExecArgs(["--skip-git-repo-check", "Question"]);
      assert.equal(denyArgs.mode, "confirm");
      let deniedError;
      try {
        await f.ports.wait(runExecCli(denyArgs, cwd), "actual default confirm CLI");
      } catch (error) {
        deniedError = error;
      }
      assert.ok(deniedError instanceof ExecCliError);
      assert.equal(
        deniedError.acquired.reply,
        "Ordinary answer after explicit noninteractive denial.",
      );
      assert.equal(deniedError.acquired.result.taskValidation, "unverified");
      assert.equal(deniedError.exitCode, 1);
      assert.equal(f.files.records.has(cwd + "/must-not-write.txt"), false);
      assert.equal(deniedCli.output.confirmedText(), deniedError.acquired.reply);
      t.diagnostic("DDD24 C3 plain render:\n" + deniedCli.output.confirmedText());
      assert.equal(deniedCli.process.listenerCount("SIGINT"), 0);

      // The accepted result survives a later output-file close failure. Confirmation
      // retries only the original descriptor; it never repeats Session/model work.
      const closeFailure = f.error("ordinary output original FD close failure", "EIO");
      f.files.plan({ op: "close", path: cwd + "/close-failed.txt", error: closeFailure });
      const closing = f.ports.defer();
      f.peer.plan({ op: "close", side: "client", gate: closing });
      f.planModel({ reply: "Complete acquired answer before the late save error." });
      const saveCli = f.cliProcess([], { isTTY: true }),
        saveArgs = parseExecArgs(["--skip-git-repo-check", "-o", "close-failed.txt", "Question"]);
      let saveOutcome;
      const savePairCount = f.peer.pairs.length;
      const saving = f.ports.ownJob(
        runExecCli(saveArgs, cwd),
        "actual CLI original close and late save",
      );
      void saving.then(
        (value) => {
          saveOutcome = { value };
        },
        (error) => {
          saveOutcome = { error };
        },
      );
      await until(
        f,
        () => f.peer.pairs.length === savePairCount + 1 && f.peer.pairs.at(-1).client.destroyed,
        "original connection close started",
      );
      assert.equal(f.peer.pairs.at(-1).client.closed, false);
      assert.equal(saveOutcome, undefined);
      closing.resolve();
      await until(f, () => saveOutcome !== undefined, "late file close error acquired");
      assert.ok(saveOutcome.error instanceof ExecCliError);
      assert.equal(
        saveOutcome.error.acquired.reply,
        "Complete acquired answer before the late save error.",
      );
      assert.equal(saveOutcome.error.acquired.result.physicalClosed, true);
      assert.equal(saveCli.output.confirmedText(), saveOutcome.error.acquired.reply);
      const { ExecOutputCloseError } = await f.load("packages/cli/src/exec-output.ts");
      const causes = [saveOutcome.error.cause];
      let originalClose;
      for (let index = 0; index < causes.length && index < 32; index++) {
        const error = causes[index];
        if (error instanceof ExecOutputCloseError) {
          originalClose = error;
          break;
        }
        if (error?.cause !== undefined) causes.push(error.cause);
        if (Array.isArray(error?.errors)) causes.push(...error.errors);
      }
      assert.ok(originalClose instanceof ExecOutputCloseError);
      assert.equal(originalClose.cause, closeFailure);
      const savedRequests = f.requests.length;
      await f.ports.wait(originalClose.confirmClose(), "same original output FD close retry");
      assert.equal(f.requests.length, savedRequests);
      assert.equal(
        [...f.files.handles]
          .filter((row) => row.path === cwd + "/close-failed.txt")
          .every((row) => row.closed),
        true,
      );

      const cold = await f.coldHost();
      assert.equal(cold.exec.status(finals[0].submissionId).status, "unconfirmed");
      const boundModel = await f.modelClient.bind("default");
      const headless = {
        boundModel,
        mode: "confirm",
        ephemeral: false,
        historyDirectory: "/exec-integration/state/sessions",
        executionOrigin: "exec",
      };
      f.files.seed(
        "/exec-integration/state/sessions/wrong-origin.jsonl",
        JSON.stringify({ role: "user", content: "ordinary chat history", source: "user" }) + "\n",
      );
      const wrongBefore = f.requests.length,
        wrongBytes = Buffer.from(
          f.files.records.get("/exec-integration/state/sessions/wrong-origin.jsonl").bytes,
        );
      await assert.rejects(
        f.ports.wait(
          cold.runtime.sessions.resumeHeadless("wrong-origin", cwd, headless),
          "original wrong-origin cold restore",
        ),
        /来源|context/,
      );
      assert.equal(f.requests.length, wrongBefore);
      assert.ok(
        wrongBytes.equals(
          f.files.records.get("/exec-integration/state/sessions/wrong-origin.jsonl").bytes,
        ),
      );
      f.ports.advanceTime(1);
      const legacyBytes =
        JSON.stringify({ role: "user", content: "legacy ordinary exec input", source: "exec" }) +
        "\n" +
        JSON.stringify({ role: "assistant", content: "legacy ordinary answer" }) +
        "\n";
      f.files.seed("/exec-integration/state/sessions/legacy-exec.jsonl", legacyBytes);
      const legacyStarted = f.requests.length;
      const legacyGate = f.ports.defer();
      f.planModel({ reply: "Fresh restored ordinary answer.", gate: legacyGate });
      const legacyConnection = await connect(f),
        legacyInput = request(f, { cwd: "/exec-integration/other-project", resumeLast: true });
      const resumed = runObserved(f, legacyConnection, legacyInput),
        resumedTurn = await originalTurn(f, resumed);
      await until(
        f,
        () => f.requests.length === legacyStarted + 1 && f.bodies.at(-1)?.pending === true,
        "same original legacy restored model request started",
      );
      assert.equal(resumed.receipt.sessionId, "legacy-exec");
      assert.equal(resumedTurn.entry.session.workspaceRoot, "/exec-integration/other-project");
      assert.equal(cold.runtime.sessions.status("legacy-exec").permissionMode, "confirm");
      assert.ok(JSON.stringify(f.requests.at(-1).messages).includes("legacy ordinary exec input"));
      legacyGate.resolve();
      const restored = await f.ports.wait(resumed.promise, "original legacy fresh cwd restore");
      assert.equal(restored.result.status, "completed");
      assert.ok(
        f.files.records
          .get("/exec-integration/state/sessions/legacy-exec.jsonl")
          .bytes.subarray(0, Buffer.byteLength(legacyBytes))
          .equals(Buffer.from(legacyBytes)),
      );

      // Ephemeral turns and their original manual compact borrow the same audit source.
      const auditDir = "/exec-integration/state/exec-audit";
      const ephemeral = await f.ports.wait(
        cold.runtime.sessions.startHeadless(cwd, {
          ...headless,
          ephemeral: true,
          historyDirectory: auditDir,
        }),
        "original ephemeral Session creation",
      );
      f.planModel({ reply: "Ordinary retained ephemeral answer." });
      const submitted = await f.ports.wait(
        cold.runtime.sessions.sendSubmission(ephemeral.id, "Ordinary ephemeral question.", {
          submissionId: f.ports.randomUUID(),
        }),
        "original ephemeral submission",
      );
      assert.equal(submitted.status, "completed");
      const source = auditDir + "/" + ephemeral.id + ".jsonl";
      const rawBefore = Buffer.from(f.files.records.get(source).bytes);
      assert.equal(
        f.files.records.has("/exec-integration/state/sessions/" + ephemeral.id + ".jsonl"),
        false,
      );
      f.planModel({
        reply:
          "## 任务意图\n普通问答。\n## 生效约束\n使用原审计源。\n## 已完成\n已回答。\n## 未知与风险\n无。\n## 下一步计划\n继续普通问答。",
      });
      const compact = await f.ports.wait(
        cold.runtime.sessions.compact(ephemeral.id, undefined, { manual: true }),
        "original ephemeral manual compact",
      );
      assert.equal(compact.compacted, true);
      const snapshots = f.files.calls.filter(
        (row) =>
          row.op === "copyFile" && row.path.startsWith(auditDir + "/" + ephemeral.id + ".arc-"),
      );
      assert.equal(snapshots.length, 1);
      assert.ok(
        [...f.files.records.keys()].some((path) =>
          path.startsWith(auditDir + "/" + ephemeral.id + ".arc-"),
        ),
      );
      assert.ok(f.files.records.get(source).bytes.subarray(0, rawBefore.length).equals(rawBefore));
      assert.equal(
        f.files.calls.some((row) =>
          row.path.startsWith("/exec-integration/state/sessions/" + ephemeral.id),
        ),
        false,
      );
      await f.ports.wait(
        cold.runtime.sessions.exit(ephemeral.id),
        "same ephemeral Session physical close",
      );
      assert.equal(cold.registry.list().length, 0);
    });
  },
);
