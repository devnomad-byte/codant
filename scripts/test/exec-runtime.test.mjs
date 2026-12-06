// DDD24 NEW. ROOT is the only evaluator; unfinished contract cases fail closed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { withExecRuntime } from "./fixtures/exec-runtime-loader.mjs";

test("DDD24 A: actual CLI parser and verified exec transfer", async () => {
  await withExecRuntime(async (f) => {
    const { parseExecArgs } = await f.load("packages/cli/src/exec-arguments.ts");
    const plain = (value) => JSON.parse(JSON.stringify(value));
    const empty = parseExecArgs([]);
    assert.equal(empty.command, "run");
    assert.equal(empty.prompt, undefined);
    assert.equal(empty.mode, "confirm");
    assert.equal(empty.stdin, false);
    assert.ok(Object.isFrozen(empty) && Object.isFrozen(empty.images));
    const stdinOnly = parseExecArgs(["-"]);
    assert.equal(stdinOnly.prompt, undefined);
    assert.equal(stdinOnly.stdin, true);
    const original = [
      "ordinary request",
      "-",
      "--json",
      "--mode",
      "plan",
      "--model",
      "fixture-model",
      "--image",
      "/exec-fixture/ordinary.png",
      "--ephemeral",
      "--skip-git-repo-check",
      "-o",
      "/exec-fixture/answer.txt",
    ];
    const before = [...original];
    assert.deepEqual(plain(parseExecArgs(original)), {
      command: "run",
      prompt: "ordinary request",
      stdin: true,
      json: true,
      mode: "plan",
      model: "fixture-model",
      images: ["/exec-fixture/ordinary.png"],
      ephemeral: true,
      skipGitRepoCheck: true,
      outputFile: "/exec-fixture/answer.txt",
    });
    assert.deepEqual(original, before, "original argv remains intact");
    const literal = parseExecArgs(["--", "--looks-option", "resume", "-"]);
    assert.equal(literal.prompt, "--looks-option resume -");
    assert.equal(literal.stdin, false);
    const resumed = parseExecArgs(["resume", "--last", "ordinary followup"]);
    assert.equal(resumed.command, "resume");
    assert.equal(resumed.prompt, "ordinary followup");
    assert.equal(resumed.mode, "confirm");
    const invalid = [
      [["--unknown"], /未知选项/],
      [["-o", "first.txt", "--output-last-message", "second.txt"], /不能重复/],
      [["--model"], /缺少值/],
      [["--mode", "invalid"], /未知 --mode/],
      [["resume", "specified-id"], /需要 --last/],
      [
        [
          "--image",
          "1.png",
          "--image",
          "2.png",
          "--image",
          "3.png",
          "--image",
          "4.png",
          "--image",
          "5.png",
        ],
        /最多 4/,
      ],
    ];
    for (const [argv, expected] of invalid) assert.throws(() => parseExecArgs(argv), expected);
    assert.equal(f.ports.state.owners.length, 0, "parsing does not accept a business owner");
    const p = await f.load("packages/api/src/exec-protocol.ts");
    const { ExecTransferPool, ExecTransferError } = await f.load(
      "packages/api/src/exec-transfer.ts",
    );
    const pool = new ExecTransferPool();
    f.ports.ownOwner(
      pool,
      pool.close,
      function () {
        assert.equal(this.retainedBytes, 0, "same original pool released its buffers");
      },
      "ExecTransferPool original close/accessor proof",
    );
    const sha = (value) => createHash("sha256").update(value).digest("hex");
    const submissionId = "10000000-0000-4000-8000-000000000001";
    const otherId = "10000000-0000-4000-8000-000000000002";
    const base = { submissionId, cwd: "/exec-fixture", text: "ordinary request" };
    const image = {
      mime: "image/png",
      dataB64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV0kAAAAASUVORK5CYII=",
    };
    const expectedError = (kind) => (error) =>
      error instanceof ExecTransferError && error.kind === kind;
    function open(owner, bytes, digest, id = submissionId) {
      const response = pool.open(owner, f.clone({ submissionId: id, bytes, sha256: digest }));
      assert.ok(p.execInputOpenResponseSchema.safeParse(response).success);
      assert.equal(response.offset, 0);
      return response.transferId;
    }
    function upload(owner, value, metadata = {}) {
      const raw = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value), "utf8");
      const transferId = open(
        owner,
        raw.length,
        metadata.sha256 ?? sha(raw),
        metadata.submissionId ?? submissionId,
      );
      for (let offset = 0, part = 0; offset < raw.length; part++) {
        assert.ok(part < 1024, "bounded original input pieces");
        const next = Math.min(offset + 32768, raw.length);
        const response = pool.append(
          owner,
          f.clone({ transferId, offset, dataB64: raw.subarray(offset, next).toString("base64") }),
        );
        assert.ok(p.execInputAppendResponseSchema.safeParse(response).success);
        assert.equal(response.transferId, transferId);
        assert.equal(response.offset, next, "real byte receipt acknowledged the original piece");
        offset = next;
      }
      return transferId;
    }
    function reserve(owner, request = base) {
      const transferId = upload(owner, request);
      assert.ok(p.execRunParamsSchema.safeParse({ transferId }).success);
      const taken = pool.take(owner, transferId);
      assert.ok(p.execResultCloseParamsSchema.safeParse({ token: taken.replyToken }).success);
      return taken;
    }
    function receive(owner, reference, taskId, expectedText) {
      const parts = [];
      let offset = 0;
      for (let count = 0; count < 512; count++) {
        const row = pool.read(owner, reference.token, offset);
        assert.ok(p.execResultReadResponseSchema.safeParse(row).success);
        assert.equal(row.token, reference.token);
        assert.equal(row.taskId, taskId);
        assert.equal(row.offset, offset);
        assert.equal(row.bytes, reference.bytes);
        assert.equal(row.sha256, reference.sha256);
        const raw = Buffer.from(row.dataB64, "base64");
        assert.equal(raw.toString("base64"), row.dataB64);
        assert.ok(raw.length <= 32768);
        assert.equal(row.nextOffset, offset + raw.length);
        parts.push(raw);
        offset = row.nextOffset;
        if (row.done) break;
        assert.ok(raw.length > 0 && count < 511);
      }
      assert.equal(offset, reference.bytes);
      const complete = Buffer.concat(parts);
      assert.equal(sha(complete), reference.sha256);
      assert.ok(
        new TextDecoder("utf-8", { fatal: true }).decode(complete) === expectedText,
        "complete original UTF8 reply, including cross-part Unicode, was delivered",
      );
      return parts.length;
    }
    assert.equal(p.EXEC_PROTOCOL_VERSION, "0.9");
    assert.equal(p.EXEC_TEXT_BYTES, 1048576);
    assert.equal(p.EXEC_IMAGE_B64_CHARS, 5242880);
    assert.equal(p.EXEC_REPLY_BYTES, 16777216);
    assert.equal(p.EXEC_POOL_BYTES, 67108864);
    assert.equal(Array.from(p.EXEC_METHODS).length, 9);
    assert.equal(
      p.execRequestSchema.safeParse(f.clone({ ...base, approved: true })).success,
      false,
    );
    assert.equal(
      p.execInputOpenParamsSchema.safeParse({
        submissionId,
        bytes: 33554433,
        sha256: sha("ordinary"),
      }).success,
      false,
    );
    assert.equal(
      p.execRequestSchema.safeParse(f.clone({ ...base, images: Array(5).fill(image) })).success,
      false,
    );
    assert.equal(
      p.execEventNotificationSchema.safeParse(
        f.clone({
          submissionId,
          event: {
            sessionId: "session",
            turnId: "turn",
            seq: 1,
            type: "turn/completed",
            at: 1,
            reply: "reply must use the result transfer",
          },
        }),
      ).success,
      false,
    );

    // Independent byte framing crosses a four-byte character at the first 32KiB boundary.
    const prefix = JSON.stringify({ ...base, text: "" });
    const prefixBytes = Buffer.byteLength(prefix.slice(0, prefix.indexOf('"text":"') + 8));
    const stdin =
      "x".repeat(32767 - prefixBytes) + "😀\r\n" + "ordinary stdin 原文\r\n".repeat(128);
    const request = {
      ...base,
      text: stdin,
      images: [image],
      modelAlias: "fixture-model",
      ephemeral: true,
    };
    const originalJson = JSON.stringify(request);
    const rawInput = Buffer.from(originalJson);
    assert.equal(rawInput.indexOf(Buffer.from("😀")), 32767);
    const first = reserve("first", request);
    assert.equal(first.request.text, stdin);
    assert.deepEqual(plain(first.request.images), [image]);
    assert.equal(first.request.modelAlias, "fixture-model");
    assert.equal(first.request.mode, "confirm");
    assert.equal(first.request.ephemeral, true);
    assert.equal(
      JSON.stringify(request),
      originalJson,
      "input and image content were not rewritten",
    );
    assert.equal(
      pool.retainedBytes,
      16777216,
      "reply capacity was reserved before business dispatch",
    );
    f.ports.advanceTime(300001 - 1);
    assert.equal(
      pool.retainedBytes,
      16777216,
      "business reservation has no artificial 30s task deadline",
    );
    const reply = "y".repeat(32767) + "😀\n答复尾端";
    const ref = pool.retain("first", first.replyToken, "original-task", reply);
    assert.ok(p.execReplyReferenceSchema.safeParse(ref).success);
    assert.equal(ref.bytes, Buffer.byteLength(reply));
    assert.equal(ref.sha256, sha(Buffer.from(reply)));
    assert.throws(() => pool.read("other", ref.token, 0), expectedError("expired"));
    assert.throws(() => pool.read("first", ref.token, 1), expectedError("invalid"));
    assert.equal(receive("first", ref, "original-task", reply), 2);
    assert.throws(() => pool.closeReply("other", ref.token), expectedError("expired"));
    assert.deepEqual(plain(pool.closeReply("first", ref.token)), { ok: true });
    assert.equal(pool.retainedBytes, 0);

    let transferId = open("offset", 1, sha(Buffer.from([0])));
    assert.throws(
      () => pool.append("offset", { transferId, offset: 1, dataB64: "AA==" }),
      expectedError("invalid"),
    );
    assert.equal(pool.retainedBytes, 0);
    transferId = open("canonical", 1, sha(Buffer.from([0])));
    assert.throws(
      () => pool.append("canonical", { transferId, offset: 0, dataB64: "AB==" }),
      expectedError("invalid"),
    );
    assert.equal(pool.retainedBytes, 0);
    const tooWide = Buffer.alloc(32769, 97).toString("base64");
    transferId = open("chunk-budget", 32769, sha("ordinary"));
    const tooWideParams = { transferId, offset: 0, dataB64: tooWide };
    assert.ok(
      p.execInputAppendParamsSchema.safeParse(tooWideParams).success,
      "encoded length alone does not prove decoded bytes",
    );
    assert.throws(() => pool.append("chunk-budget", tooWideParams), expectedError("invalid"));
    assert.equal(pool.retainedBytes, 0);
    transferId = upload("hash", base, { sha256: "0".repeat(64) });
    assert.throws(() => pool.take("hash", transferId), expectedError("invalid"));
    assert.equal(pool.retainedBytes, 0);
    transferId = upload("identity", base, { submissionId: otherId });
    assert.throws(() => pool.take("identity", transferId), expectedError("invalid"));
    assert.equal(pool.retainedBytes, 0);
    transferId = upload("utf8", Buffer.from([0xc3, 0x28]));
    assert.throws(
      () => pool.take("utf8", transferId),
      (error) => error?.name === "TypeError",
    );
    assert.equal(pool.retainedBytes, 0);
    transferId = open("partial", 2, sha(Buffer.from([0, 0])));
    pool.append("partial", { transferId, offset: 0, dataB64: "AA==" });
    assert.throws(() => pool.take("partial", transferId), expectedError("invalid"));
    assert.equal(pool.retainedBytes, 0);
    transferId = upload("text-bytes", { ...base, text: "😀".repeat(262145) });
    assert.throws(() => pool.take("text-bytes", transferId), expectedError("invalid"));
    assert.equal(pool.retainedBytes, 0);
    transferId = upload("resume-scope", { ...base, ephemeral: true, resumeLast: true });
    assert.throws(() => pool.take("resume-scope", transferId), expectedError("invalid"));
    assert.equal(pool.retainedBytes, 0);
    {
      const atCap = { mime: "image/png", dataB64: "A".repeat(5242880) };
      assert.equal(
        p.execImageSchema.safeParse(atCap).success,
        true,
        "encoded character cap is accepted without widening it",
      );
      assert.equal(
        p.execImageSchema.safeParse({ ...atCap, dataB64: atCap.dataB64 + "AAAA" }).success,
        false,
      );
    }

    transferId = open("draft-expiry", 2, sha(Buffer.from([0, 0])));
    f.ports.advanceTime(119999);
    pool.append("draft-expiry", { transferId, offset: 0, dataB64: "AA==" });
    f.ports.advanceTime(1);
    assert.equal(pool.retainedBytes, 0);
    assert.throws(() => pool.take("draft-expiry", transferId), expectedError("expired"));
    const expiring = reserve("reply-expiry");
    pool.retain("reply-expiry", expiring.replyToken, "expiry-task", "ordinary retained response");
    f.ports.advanceTime(29999);
    pool.read("reply-expiry", expiring.replyToken, 0);
    f.ports.advanceTime(29999);
    assert.ok(pool.retainedBytes > 0, "current acknowledged read renewed only the result cache");
    f.ports.advanceTime(1);
    assert.equal(pool.retainedBytes, 0);
    assert.throws(
      () => pool.read("reply-expiry", expiring.replyToken, 0),
      expectedError("expired"),
    );

    {
      const large = reserve("wide-reply");
      const fullReply = "z".repeat(16777212) + "😀";
      const wideRef = pool.retain("wide-reply", large.replyToken, "wide-task", fullReply);
      assert.equal(wideRef.bytes, 16777216);
      assert.equal(receive("wide-reply", wideRef, "wide-task", fullReply), 512);
      assert.equal(
        pool.retainedBytes,
        16777216,
        "read completion does not forge a close confirmation",
      );
      assert.ok(
        p.execResultCloseResponseSchema.safeParse(pool.closeReply("wide-reply", wideRef.token))
          .success,
      );
      assert.equal(pool.retainedBytes, 0);
    }
    const excessive = reserve("excess-reply");
    assert.throws(
      () =>
        pool.retain("excess-reply", excessive.replyToken, "original-task", "q".repeat(16777217)),
      expectedError("capacity"),
    );
    assert.equal(
      pool.retainedBytes,
      0,
      "over-budget output is rejected, never cropped into successful delivery",
    );
    const detached = reserve("disconnect");
    const acceptedRequest = detached.request;
    pool.disconnect("disconnect");
    assert.equal(pool.retainedBytes, 0);
    assert.equal(
      acceptedRequest.text,
      base.text,
      "disconnect releases transfer memory without rewriting the original taken request",
    );
    assert.throws(
      () => pool.retain("disconnect", detached.replyToken, "original-task", "ordinary response"),
      expectedError("closed"),
    );
    // Cancellation of an accepted Session belongs to the forthcoming actual RPC owner case.

    const heldReservations = [reserve("capacity-1"), reserve("capacity-2"), reserve("capacity-3")];
    assert.equal(pool.retainedBytes, 50331648);
    transferId = upload("capacity-4", base);
    assert.throws(() => pool.take("capacity-4", transferId), expectedError("capacity"));
    assert.equal(
      pool.retainedBytes,
      50331648,
      "failed pre-run reservation preserved the original held owners",
    );
    heldReservations.forEach((row, index) =>
      pool.closeReply("capacity-" + (index + 1), row.replyToken),
    );
    assert.equal(pool.retainedBytes, 0);
    open("draft-capacity-1", 33554432, sha("ordinary"));
    open("draft-capacity-2", 33554432, sha("ordinary"));
    assert.equal(pool.retainedBytes, 67108864);
    assert.throws(() => open("draft-capacity-3", 1, sha("ordinary")), expectedError("capacity"));
    assert.equal(pool.retainedBytes, 67108864);
    pool.disconnect("draft-capacity-1");
    assert.equal(pool.retainedBytes, 33554432);
    pool.close();
    assert.equal(pool.retainedBytes, 0);
    assert.throws(
      () => pool.open("closed", { submissionId, bytes: 1, sha256: sha("ordinary") }),
      expectedError("closed"),
    );
    assert.equal(f.ports.state.timers.size, 0, "original pool cleared its timers");
    assert.ok(f.ports.state.unrefs > 0, "original timeout unref calls crossed the finite port");
  });
});
