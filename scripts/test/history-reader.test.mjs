// Actual read-only reader/tokenizer. Faults alter read results only; source fixtures remain.
import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
await import("./fixtures/history-parser-fixture-loader.mjs");
const { faults, calls } = await import("./fixtures/session-read-fixture-loader.mjs");
const { SessionHistoryReader, HistorySourceChangedError } =
  await import("../../packages/core/src/ant/session-history-reader.ts");
const record = (role, content) => JSON.stringify({ role, content }) + "\n";
const fault = (code) => Object.assign(new Error("fixture " + code), { code });
async function fixture(t, raw, run, id = "history") {
  const dir = await mkdtemp(join(tmpdir(), "codant-ddd11-reader-"));
  const path = join(dir, id + ".jsonl");
  await writeFile(path, raw, { flag: "wx" });
  const readers = [];
  const open = async (source = "sessions") => {
    const reader = await SessionHistoryReader.open(dir, id, source);
    readers.push(reader);
    return reader;
  };
  faults.clear();
  calls.length = 0;
  try {
    await run({ dir, path, open });
  } finally {
    faults.clear(); // Cleanup releases retained handles without injecting another fixture failure.
    await Promise.all(readers.map((reader) => reader.close()));
    assert.equal(
      calls.filter((c) => c === "openR:" + path).length,
      calls.filter((c) => c === "closeR:" + path).length,
    );
    t.diagnostic("Preserved fixture: " + dir);
  }
}
async function pages(reader, initial) {
  const output = initial ? [initial] : [];
  let cursor = initial?.nextCursor ?? 0;
  for (let n = 0; n < 300; n++) {
    if (output.at(-1)?.done) return output;
    const page = await reader.read(cursor);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 14 * 1024);
    assert.ok(page.fragments.length <= 64);
    assert.equal(
      calls.filter((c) => c.startsWith("openR:")).length,
      calls.filter((c) => c.startsWith("closeR:")).length,
      "A returned page holds no descriptor",
    );
    const frame = JSON.stringify({ jsonrpc: "2.0", id: "汉".repeat(330), result: page }) + "\n";
    assert.ok(Buffer.byteLength(frame) <= 16 * 1024);
    output.push(page);
    cursor = page.nextCursor;
  }
  throw new Error("Bounded fixture failed to finish within 300 pages");
}
function body(output, field = "content", lineOffset = 0) {
  return output
    .flatMap((page) => page.fragments)
    .filter((f) => f.kind === "text" && f.field === field && f.lineOffset === lineOffset)
    .map((f) => f.text)
    .join("");
}
function gate() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function waitFor(ready) {
  const deadline = Date.now() + 3000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, "Read gate not entered");
    await tick();
  }
}

test("long raw content and tool data reassemble across bounded read pages", async (t) => {
  const content = "旧对话🙂".repeat(17000),
    args = "完整参数🙂".repeat(13000),
    result = "工具结果🙂".repeat(15000);
  const first =
    JSON.stringify({
      content,
      toolCalls: [{ callId: "call", name: "read", arguments: args }],
      role: "assistant",
      compacted: true,
      searchCalls: [{ encryptedContent: "SECRET_REPLAY" }],
    }) + "\n";
  const raw = first + record("tool", result);
  await fixture(t, raw, async ({ path, open }) => {
    const reader = await open(),
      output = await pages(reader);
    assert.equal(body(output), content);
    assert.equal(body(output, "toolCalls.arguments"), args);
    assert.equal(body(output, "content", Buffer.byteLength(first)), result);
    assert.ok(!JSON.stringify(output).includes("SECRET_REPLAY"));
    const terminal = output.flatMap((p) => p.fragments).filter((f) => f.kind === "record");
    assert.deepEqual(
      terminal.map((f) => [f.role, f.compacted, f.valid]),
      [
        ["assistant", true, true],
        ["tool", false, true],
      ],
    );
    assert.equal(await readFile(path, "utf8"), raw);
  });
});

test("capture excludes appended tail until the user explicitly opens again", async (t) => {
  const raw = record("user", "旧正文"),
    added = record("assistant", "新追加");
  await fixture(t, raw, async ({ path, open }) => {
    const before = await open();
    await writeFile(path, added, { flag: "a" }); // Append only to this new dedicated fixture.
    assert.equal(body(await pages(before)), "旧正文");
    const reopened = await pages(await open());
    assert.equal(body(reopened, "content", Buffer.byteLength(raw)), "新追加");
    assert.equal(await readFile(path, "utf8"), raw + added);
  });
});

test("bad UTF8 is confined to its line and a valid no-LF final record survives", async (t) => {
  const broken = Buffer.concat([
    Buffer.from('{"role":"user","content":"'),
    Buffer.from([255]),
    Buffer.from('"}\n'),
  ]);
  const good = Buffer.from(JSON.stringify({ role: "assistant", content: "后续中文🙂" }));
  const raw = Buffer.concat([broken, good]);
  await fixture(t, raw, async ({ path, open }) => {
    const output = await pages(await open());
    assert.equal(body(output, "content", broken.length), "后续中文🙂");
    const all = output.flatMap((p) => p.fragments);
    assert.ok(all.some((f) => f.kind === "notice" && f.lineOffset === 0));
    assert.deepEqual(
      all.filter((f) => f.kind === "record").map((f) => f.valid),
      [false, true],
    );
    assert.deepEqual(await readFile(path), raw);
  });
});

test("mid-page IO retry retains consumed but unpublished text and same-sequence reads reuse one commit", async (t) => {
  const content = "重试原文🙂".repeat(9000),
    raw = record("user", content);
  await fixture(t, raw, async ({ path, open }) => {
    const reader = await open();
    let reads = 0;
    faults.set("readChunk:" + path, async (fd, ...args) => {
      if (++reads === 2) throw fault("EACCES");
      return fd.read(...args);
    });
    await assert.rejects(reader.read(0), /EACCES/);
    faults.clear();
    const [first, duplicate] = await Promise.all([reader.read(0), reader.read(0)]);
    assert.equal(first, duplicate);
    assert.equal(body(await pages(reader, first)), content);
    assert.equal(await readFile(path, "utf8"), raw);
  });
});

test("close invalidates before awaiting a physically pending read", async (t) => {
  const raw = record("user", "停读正文");
  await fixture(t, raw, async ({ path, open }) => {
    const reader = await open(),
      entered = gate(),
      release = gate();
    faults.set("readChunk:" + path, async (fd, ...args) => {
      entered.resolve();
      await release.promise;
      return fd.read(...args);
    });
    const reading = reader.read(0);
    reading.catch(() => undefined);
    let closed = false,
      closing;
    try {
      await waitFor(() => calls.includes("readChunk:" + path));
      await entered.promise;
      closing = reader.close().then(() => {
        closed = true;
      });
      await tick();
      assert.equal(closed, false);
    } finally {
      release.resolve();
      await Promise.allSettled([reading, closing]);
    }
    await assert.rejects(reading, /关闭/);
    await closing;
    await assert.rejects(reader.read(0), /关闭/);
    assert.equal(await readFile(path, "utf8"), raw);
  });
});

test("injected replacement or shrink is terminal while the last committed page remains readable", async (t) => {
  const raw = record("user", "来源保留🙂".repeat(9000));
  await fixture(t, raw, async ({ path, open }) => {
    for (const type of ["replacement", "shrink"]) {
      const reader = await open(),
        first = await reader.read(0);
      faults.set("lstat:" + path, async (...args) => {
        const info = await lstat(...args);
        return Object.assign(Object.create(info), {
          ...(type === "replacement" ? { ino: info.ino + 1n } : { size: 0n }),
        });
      });
      await assert.rejects(reader.read(first.nextCursor), HistorySourceChangedError);
      const count = calls.length;
      assert.equal(await reader.read(0), first);
      await assert.rejects(reader.read(first.nextCursor), HistorySourceChangedError);
      assert.equal(calls.length, count);
      faults.clear();
      await reader.close();
    }
    assert.equal(await readFile(path, "utf8"), raw);
  });
});

test("failure after actual FD close leaves parser and cursor untouched for retry", async (t) => {
  const raw = record("user", "关闭后再试🙂");
  await fixture(t, raw, async ({ path, open }) => {
    const reader = await open();
    const dataHandles = new Set(),
      closeCause = fault("EIO");
    faults.set("readChunk:" + path, (fd, ...args) => {
      dataHandles.add(fd);
      return fd.read(...args);
    });
    faults.set("closeR:" + path, (fd) => {
      if (dataHandles.has(fd)) throw closeCause;
    });
    await assert.rejects(reader.read(0), /关闭历史来源失败/);
    faults.clear();
    assert.equal(body(await pages(reader)), "关闭后再试🙂");
    assert.equal(await readFile(path, "utf8"), raw);
  });
});

test("source change plus close failure remains terminal and preserves both causes", async (t) => {
  const raw = record("user", "原始来源🙂".repeat(9000));
  await fixture(t, raw, async ({ path, open }) => {
    const reader = await open(),
      first = await reader.read(0);
    const statCounts = new WeakMap();
    let dataHandle;
    faults.set("readStat:" + path, async (fd, ...args) => {
      const info = await fd.stat(...args);
      const count = (statCounts.get(fd) ?? 0) + 1;
      statCounts.set(fd, count);
      if (count < 2) return info;
      dataHandle = fd;
      return Object.assign(Object.create(info), { ino: info.ino + 1n });
    });
    const closeCause = fault("EIO");
    faults.set("closeR:" + path, (fd) => {
      if (fd === dataHandle) throw closeCause;
    });
    await assert.rejects(reader.read(first.nextCursor), (error) => {
      assert.ok(error instanceof HistorySourceChangedError);
      assert.match(error.message, /关闭历史来源失败.*EIO/);
      assert.ok(error.cause instanceof AggregateError);
      assert.equal(error.cause.errors.length, 2);
      assert.ok(error.cause.errors[0] instanceof HistorySourceChangedError);
      const closeAggregate = error.cause.errors[1];
      assert.ok(closeAggregate instanceof AggregateError);
      assert.equal(closeAggregate.errors.length, 1);
      assert.equal(closeAggregate.errors[0], closeCause);
      return true;
    });
    faults.clear();
    const count = calls.length;
    assert.equal(await reader.read(0), first);
    await assert.rejects(reader.read(first.nextCursor), HistorySourceChangedError);
    assert.equal(calls.length, count, "Terminal source failure must never resume source IO");
    assert.equal(await readFile(path, "utf8"), raw);
  });
});

test("pending read and explicit close both expose actual-close failure before recovery", async (t) => {
  const raw = record("user", "关闭结果必须如实");
  await fixture(t, raw, async ({ path, open }) => {
    const reader = await open(),
      entered = gate(),
      release = gate();
    let dataHandle;
    faults.set("readChunk:" + path, async (fd, ...args) => {
      dataHandle = fd;
      entered.resolve();
      await release.promise;
      return fd.read(...args);
    });
    const reading = reader.read(0);
    reading.catch(() => undefined);
    let closing;
    try {
      await waitFor(() => calls.includes("readChunk:" + path));
      await entered.promise;
      const closeCause = fault("EIO");
      faults.set("closeR:" + path, (fd) => {
        if (fd === dataHandle) throw closeCause;
      });
      closing = reader.close();
      closing.catch(() => undefined);
      await tick();
    } finally {
      release.resolve();
      await Promise.allSettled([reading, closing]);
    }
    await assert.rejects(reading, /关闭历史来源失败.*EIO/);
    await assert.rejects(closing, /关闭历史来源失败.*EIO/);
    faults.clear();
    await reader.close();
    assert.equal(await readFile(path, "utf8"), raw);
  });
});

test("same-identity metadata growth races remain retryable on the original cursor", async (t) => {
  const raw = record("user", "合法增长竞态🙂".repeat(300));
  await fixture(t, raw, async ({ path, open }) => {
    const reader = await open();
    faults.set("lstat:" + path, async (...args) => {
      const info = await lstat(...args);
      return Object.assign(Object.create(info), { size: info.size + 1n });
    });
    await assert.rejects(reader.read(0), (error) => {
      assert.ok(error instanceof Error);
      assert.ok(!(error instanceof HistorySourceChangedError));
      assert.match(error.message, /历史原文件来源变化/);
      return true;
    });
    faults.clear();
    assert.equal(body(await pages(reader)), "合法增长竞态🙂".repeat(300));
    assert.equal(await readFile(path, "utf8"), raw);
  });
});

test("hidden replay scan obeys its real 128KiB IO cap and archives stay read only", async (t) => {
  const raw =
    JSON.stringify({
      searchCalls: [{ encryptedContent: "x".repeat(350000) }],
      role: "user",
      content: "尾部公开",
    }) + "\n";
  await fixture(
    t,
    raw,
    async ({ dir, path, open }) => {
      const reader = await open("archives");
      let readBytes = 0;
      faults.set("readChunk:" + path, async (fd, ...args) => {
        const result = await fd.read(...args);
        readBytes += result.bytesRead;
        return result;
      });
      const first = await reader.read(0);
      assert.equal(readBytes, 128 * 1024);
      assert.equal(first.progress.readBytes, readBytes);
      assert.equal(first.done, false);
      assert.deepEqual(first.fragments, []);
      faults.clear();
      assert.equal(body(await pages(reader, first)), "尾部公开");
      const callCount = calls.length;
      await assert.rejects(SessionHistoryReader.open(dir, "history.arc-1", "sessions"));
      assert.equal(calls.length, callCount);
      assert.equal(await readFile(path, "utf8"), raw);
    },
    "history.arc-1",
  );
});
