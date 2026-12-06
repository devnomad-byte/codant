import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { withExecIo } from "./fixtures/exec-io-loader.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV0kAAAAASUVORK5CYII=",
  "base64",
);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const base = "/exec-io-fixture";

test("DDD24 C: actual CLI input and output resource confirmations", async (t) => {
  await withExecIo(async ({ ports, load }) => {
    const input = await load("packages/cli/src/exec-input.ts");
    const output = await load("packages/cli/src/exec-output.ts");
    const { files, streams, watch, flush } = ports;

    const originalText = "完整 stdin\n" + "a".repeat(65525) + "🙂 尾\n";
    const stdin = streams.readable(),
      inputBytes = Buffer.from(originalText);
    const reading = watch(input.readExecStdin(stdin, false));
    const emoji = inputBytes.indexOf(Buffer.from("🙂"));
    stdin.feed(inputBytes.subarray(0, emoji + 1));
    stdin.feed(inputBytes.subarray(emoji + 1, emoji + 3));
    stdin.feed(inputBytes.subarray(emoji + 3));
    stdin.end();
    assert.equal(await reading.promise, originalText);
    assert.equal(stdin.paused, 1);
    assert.equal(stdin.listeners.length, 0);
    await assert.rejects(watch(input.readExecStdin(stdin, false)).promise, /重复读取/);
    const tty = streams.readable({ isTTY: true });
    assert.equal(await watch(input.readExecStdin(tty, false)).promise, undefined);
    assert.equal(tty.listeners.length, 0);
    assert.equal(tty.paused, 0);
    const explicit = watch(input.readExecStdin(tty, true));
    tty.feed(Buffer.from("TTY explicit"));
    tty.end();
    assert.equal(await explicit.promise, "TTY explicit");
    const incomplete = streams.readable();
    const incompleteRead = watch(input.readExecStdin(incomplete, false));
    incomplete.feed(Buffer.from([0xf0, 0x9f]));
    incomplete.end();
    await assert.rejects(incompleteRead.promise, { code: "ERR_ENCODING_INVALID_ENCODED_DATA" });
    const stringSource = streams.readable();
    const stringRead = watch(input.readExecStdin(stringSource, false));
    stringSource.feed("not bytes");
    await assert.rejects(stringRead.promise, /不是字节流/);
    const wide = streams.readable();
    const wideRead = watch(input.readExecStdin(wide, false));
    wide.feed(Buffer.alloc(1024 * 1024 + 1, 0x61));
    await assert.rejects(wideRead.promise, /1MiB/);
    const early = streams.readable();
    const earlyRead = watch(input.readExecStdin(early, false));
    early.closeBeforeEnd();
    await assert.rejects(earlyRead.promise, /EOF 前关闭/);
    const cancelled = streams.readable(),
      cancel = streams.controller(),
      cancelError = new Error("cancel original stdin");
    const cancelledRead = watch(input.readExecStdin(cancelled, false, cancel.signal));
    cancelled.feed(Buffer.from("accepted prefix"));
    cancel.abort(cancelError);
    await assert.rejects(cancelledRead.promise, (error) => error === cancelError);
    assert.equal(cancel.listeners.length, 0);
    assert.equal(cancelled.listeners.length, 0);
    const beforeCancel = streams.controller();
    beforeCancel.abort(cancelError);
    const untouched = streams.readable();
    await assert.rejects(
      watch(input.readExecStdin(untouched, true, beforeCancel.signal)).promise,
      (error) => error === cancelError,
    );
    assert.equal(untouched.listeners.length, 0);
    assert.equal(untouched.paused, 0);

    files.seed(base + "/images/pixel.png", png);
    files.planOpen(base + "/images/pixel.png", { maxRead: 7 });
    const images = await watch(input.readExecImages(["images/pixel.png"], base)).promise;
    assert.deepEqual(JSON.parse(JSON.stringify(images)), [
      { mime: "image/png", dataB64: png.toString("base64") },
    ]);
    const imageFd = files.descriptors.at(-1);
    assert.ok(imageFd.reads.length > 1 && imageFd.closed);
    assert.equal(imageFd.reads[0].position, 0);
    assert.equal(imageFd.stats, 2);
    assert.equal(imageFd.closeAttempts.length, 1);
    const imageMaximum = ((5 * 1024 * 1024) / 4) * 3;
    const maximumImage = Buffer.alloc(imageMaximum);
    png.copy(maximumImage);
    files.seed(base + "/images/maximum.png", maximumImage);
    const maximum = await watch(input.readExecImages(["images/maximum.png"], base)).promise;
    assert.equal(maximum[0].dataB64.length, 5 * 1024 * 1024);
    assert.equal(
      digest(Buffer.from(maximum[0].dataB64, "base64")),
      digest(maximumImage),
      "full encoded image retained",
    );
    const opensBeforeInvalidCount = files.attempts.length;
    await assert.rejects(
      watch(input.readExecImages(Array(5).fill("images/pixel.png"), base)).promise,
      /最多 4/,
    );
    assert.equal(files.attempts.length, opensBeforeInvalidCount);
    files.seed(base + "/images/oversize.png", png);
    files.planOpen(base + "/images/oversize.png", { reportedSize: BigInt(imageMaximum + 1) });
    await assert.rejects(
      watch(input.readExecImages(["images/oversize.png"], base)).promise,
      /base64 大小/,
    );
    assert.equal(files.descriptors.at(-1).reads.length, 0);
    assert.equal(files.descriptors.at(-1).closed, true);
    files.seed(base + "/images/changed.png", png);
    files.planOpen(base + "/images/changed.png", { statAfter: { mtimeNs: 101n } });
    await assert.rejects(
      watch(input.readExecImages(["images/changed.png"], base)).promise,
      /来源变化/,
    );
    assert.equal(files.descriptors.at(-1).closed, true);
    files.seed(base + "/images/receipt.png", png);
    files.planOpen(base + "/images/receipt.png", { readReceipt: 65537 });
    await assert.rejects(
      watch(input.readExecImages(["images/receipt.png"], base)).promise,
      /字节确认无效/,
    );
    assert.equal(files.descriptors.at(-1).closed, true);

    const readGate = ports.defer(),
      imageAbort = streams.controller(),
      imageAbortError = new Error("cancel accepted original image read");
    files.seed(base + "/images/held.png", png);
    files.planOpen(base + "/images/held.png", { readGate });
    const heldImage = watch(input.readExecImages(["images/held.png"], base, imageAbort.signal));
    await flush();
    const heldImageFd = files.descriptors.at(-1);
    assert.equal(heldImageFd.reads.length, 1);
    imageAbort.abort(imageAbortError);
    await flush();
    assert.equal(heldImage.outcome, undefined);
    assert.equal(heldImageFd.closeAttempts.length, 0);
    readGate.resolve();
    await assert.rejects(heldImage.promise, (error) => error === imageAbortError);
    assert.equal(heldImageFd.closed, true);
    assert.equal(heldImageFd.closeAttempts.length, 1);
    const inputCloseError = new Error("first original image FD close failed"),
      inputCloseGate = ports.defer();
    files.seed(base + "/images/close.png", png);
    files.planOpen(base + "/images/close.png", {
      closeErrors: [inputCloseError],
      closeGates: [undefined, inputCloseGate],
    });
    const closeImage = watch(input.readExecImages(["images/close.png"], base));
    await assert.rejects(
      closeImage.promise,
      (error) => error instanceof input.ExecInputCloseError && error.cause === inputCloseError,
    );
    const failedImageFd = files.descriptors.at(-1),
      inputCapability = closeImage.outcome.error;
    assert.equal(failedImageFd.closed, false);
    const inputOpens = files.attempts.length;
    const inputConfirmation = watch(inputCapability.confirmClose());
    await flush();
    assert.equal(inputConfirmation.outcome, undefined);
    assert.equal(failedImageFd.closeAttempts.length, 2);
    assert.equal(files.attempts.length, inputOpens);
    inputCloseGate.resolve();
    await inputConfirmation.promise;
    assert.equal(failedImageFd.closed, true);

    const boundaryText = "a".repeat(8191) + "🙂" + "b".repeat(8192) + " 完整\n";
    const stdout = streams.writable();
    await watch(output.writeExecOutput(stdout, boundaryText)).promise;
    assert.equal(stdout.confirmedText(), boundaryText, "all original stream bytes confirmed");
    assert.ok(stdout.accepted.length >= 3);
    for (const row of stdout.accepted)
      assert.doesNotThrow(() => new TextDecoder("utf-8", { fatal: true }).decode(row.bytes));
    const plain = streams.writable(),
      plainText = "完整回复\n🙂\n";
    await watch(output.writeExecOutput(plain, plainText)).promise;
    const json = streams.writable(),
      jsonText = JSON.stringify({ status: "completed", reply: '引号"、换行\n、🙂' }) + "\n";
    await watch(output.writeExecOutput(json, jsonText)).promise;
    assert.equal(plain.confirmedText(), plainText);
    assert.equal(json.confirmedText(), jsonText);
    t.diagnostic(
      "DDD24 C2 actual output byte render (not CLI entry):\n" +
        plain.confirmedText() +
        json.confirmedText(),
    );
    const pressure = streams.writable([{ manual: true, backpressure: true }]);
    const pressured = watch(output.writeExecOutput(pressure, "one accepted write"));
    await flush();
    assert.equal(pressure.accepted.length, 1);
    pressure.ack(0);
    await flush();
    assert.equal(pressured.outcome, undefined, "callback alone cannot confirm backpressure");
    pressure.drain();
    await pressured.promise;
    assert.equal(pressure.confirmedText(), "one accepted write");
    const callbackError = new Error("original write callback error"),
      errorStream = streams.writable([{ manual: true }]);
    const callbackFailure = watch(output.writeExecOutput(errorStream, "no replay"));
    await flush();
    errorStream.ack(0, callbackError);
    await flush();
    assert.equal(callbackFailure.outcome, undefined);
    errorStream.emit("error", callbackError);
    await assert.rejects(callbackFailure.promise, (error) => error === callbackError);
    await assert.rejects(
      watch(output.writeExecOutput(errorStream, "must not replay")).promise,
      /不能重放/,
    );
    assert.equal(errorStream.accepted.length, 1);
    const outputAbort = streams.controller(),
      outputAbortError = new Error("cancel accepted output"),
      abortStream = streams.writable([{ manual: true }]);
    const abortedOutput = watch(
      output.writeExecOutput(abortStream, "x".repeat(16384), outputAbort.signal),
    );
    await flush();
    outputAbort.abort(outputAbortError);
    await flush();
    assert.equal(abortedOutput.outcome, undefined);
    assert.equal(abortStream.accepted.length, 1);
    await assert.rejects(
      watch(output.writeExecOutput(abortStream, "no second owner")).promise,
      /待确认写入/,
    );
    abortStream.ack(0);
    await assert.rejects(abortedOutput.promise, (error) => error === outputAbortError);
    assert.equal(abortStream.accepted.length, 1);
    assert.equal(outputAbort.listeners.length, 0);
    const noWrite = streams.writable();
    await assert.rejects(
      watch(output.writeExecOutput(noWrite, "untouched", beforeCancel.signal)).promise,
      (error) => error === cancelError,
    );
    assert.equal(noWrite.accepted.length, 0);
    await assert.rejects(watch(output.writeExecOutput(noWrite, "\ud800")).promise, /无效 Unicode/);
    assert.equal(noWrite.accepted.length, 0);
    const timeoutStream = streams.writable([{ manual: true, backpressure: true }]);
    const timedOut = watch(output.writeExecOutput(timeoutStream, "accepted before deadline"));
    await flush();
    ports.advanceTime(29999);
    await flush();
    assert.equal(timedOut.outcome, undefined);
    ports.advanceTime(1);
    await assert.rejects(timedOut.promise, /30 秒/);
    const lateError = new Error("original callback fails after unknown");
    timeoutStream.ack(0, lateError);
    timeoutStream.emit("error", lateError);
    await flush();
    await assert.rejects(
      watch(output.writeExecOutput(timeoutStream, "no timeout retry")).promise,
      /不能重放/,
    );
    assert.equal(timeoutStream.accepted.length, 1);
    assert.equal(timeoutStream.listeners.length, 0);

    files.planOpen(base + "/output/new.txt", { maxWrite: 3 });
    const fileText = "文件🙂完整\n";
    await watch(output.writeExecOutputFile(base + "/output/new.txt", fileText)).promise;
    assert.equal(files.readStored(base + "/output/new.txt").toString("utf8"), fileText);
    const newFd = files.descriptors.at(-1);
    assert.equal(newFd.flags, "wx");
    assert.ok(newFd.writes.length > 1 && newFd.closed);
    assert.deepEqual(
      files.attempts.filter((row) => row.path === newFd.path).map((row) => row.flags),
      ["r+", "wx"],
    );
    assert.equal(
      newFd.writes.at(-1).position + newFd.writes.at(-1).bytesWritten,
      Buffer.byteLength(fileText),
    );
    files.seed(base + "/output/existing.txt", Buffer.from("old output that is longer"));
    const outputCloseGate = ports.defer();
    files.planOpen(base + "/output/existing.txt", { closeGates: [outputCloseGate] });
    const heldClose = watch(output.writeExecOutputFile(base + "/output/existing.txt", "new"));
    await flush(64);
    const existingFd = files.descriptors.at(-1);
    assert.equal(existingFd.flags, "r+");
    assert.equal(existingFd.truncations[0].previousBytes, 25);
    assert.equal(files.readStored(existingFd.path).toString(), "new");
    assert.equal(heldClose.outcome, undefined, "full bytes do not imply original FD close");
    assert.equal(existingFd.closed, false);
    outputCloseGate.resolve();
    await heldClose.promise;
    assert.equal(existingFd.closed, true);
    files.planOpen(base + "/output/invalid.txt", { writeReceipt: 0 });
    await assert.rejects(
      watch(output.writeExecOutputFile(base + "/output/invalid.txt", "invalid receipt")).promise,
      /字节确认无效/,
    );
    assert.equal(files.descriptors.at(-1).closed, true);
    const writeError = new Error("original file write failed"),
      closeError = new Error("original output FD close failed"),
      retryCloseGate = ports.defer();
    files.planOpen(base + "/output/failure.txt", {
      writeError,
      closeErrors: [closeError],
      closeGates: [undefined, retryCloseGate],
    });
    const failedFile = watch(
      output.writeExecOutputFile(base + "/output/failure.txt", "retain failure"),
    );
    await assert.rejects(
      failedFile.promise,
      (error) =>
        error instanceof output.ExecOutputCloseError &&
        error.cause instanceof AggregateError &&
        error.cause.cause === writeError &&
        error.cause.errors.includes(closeError),
    );
    const failedFd = files.descriptors.at(-1),
      outputCapability = failedFile.outcome.error,
      outputOpens = files.attempts.length;
    assert.equal(failedFd.closed, false);
    assert.equal(failedFd.closeAttempts[0].error, closeError);
    const outputConfirmation = watch(outputCapability.confirmClose());
    await flush();
    assert.equal(outputConfirmation.outcome, undefined);
    assert.equal(failedFd.closeAttempts.length, 2);
    assert.equal(files.attempts.length, outputOpens);
    retryCloseGate.resolve();
    await outputConfirmation.promise;
    assert.equal(failedFd.closed, true);
    const writeGate = ports.defer(),
      fileAbort = streams.controller(),
      fileAbortError = new Error("cancel accepted original file write");
    files.planOpen(base + "/output/cancelled.txt", { writeGate });
    const cancelledFile = watch(
      output.writeExecOutputFile(
        base + "/output/cancelled.txt",
        "x".repeat(16384),
        fileAbort.signal,
      ),
    );
    await flush(64);
    const cancelledFd = files.descriptors.at(-1);
    assert.equal(cancelledFd.writes.length, 1);
    fileAbort.abort(fileAbortError);
    await flush();
    assert.equal(cancelledFile.outcome, undefined);
    assert.equal(cancelledFd.closeAttempts.length, 0);
    writeGate.resolve();
    await assert.rejects(cancelledFile.promise, (error) => error === fileAbortError);
    assert.equal(cancelledFd.closed, true);
    assert.equal(cancelledFd.writes.length, 1);
    assert.equal(files.readStored(cancelledFd.path).length, 8192);
    assert.equal(ports.state.timers.size, 0);
    assert.deepEqual([...ports.state.loaded].sort(), [
      "packages/cli/src/exec-input.ts",
      "packages/cli/src/exec-output.ts",
    ]);
    streams.prove();
    files.prove();
  });
});
