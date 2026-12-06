// Only finite Github response buffers; fetch below never calls the host network.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
export function finiteGithubTransport(deny) {
  const routes = new Map(),
    requests = [],
    readers = new Set();
  let transferred = 0,
    modify;
  const json = (value) => Buffer.from(JSON.stringify(value));
  const add = (pathname, value, options = {}) => {
    assert.ok(routes.size < 520 && pathname.startsWith("/repos/demo/skills/"));
    const bytes = Buffer.isBuffer(value) ? value : json(value);
    assert.ok(bytes.length <= 3 * 1024 * 1024);
    routes.set(pathname, { bytes, ...options });
  };
  const fetch = async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, "https://api.github.com");
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers["Accept-Encoding"], "identity");
    assert.ok(requests.length < 520);
    options.signal.throwIfAborted();
    const row = { url, options };
    requests.push(row);
    const config = (await modify?.(row)) ?? routes.get(target.pathname);
    if (!config) return deny("unplanned Github response");
    const bytes = config.bytes ?? Buffer.alloc(0);
    let cursor = 0,
      closed = false,
      released = false;
    const reader = {
      async read() {
        assert.ok(!closed);
        options.signal.throwIfAborted();
        await config.readHook?.();
        options.signal.throwIfAborted();
        if (config.readError) throw config.readError;
        if (cursor >= bytes.length) return { done: true, value: undefined };
        const end = Math.min(cursor + 8192, bytes.length),
          value = bytes.subarray(cursor, end);
        cursor = end;
        transferred += value.length;
        assert.ok(transferred <= 20 * 1024 * 1024);
        return { done: false, value };
      },
      async cancel() {
        closed = true;
        if (config.closeError) throw config.closeError;
      },
      releaseLock() {
        assert.ok(!released);
        released = true;
        readers.delete(reader);
      },
    };
    const headers = new Map(Object.entries(config.headers ?? {}));
    return {
      status: config.status ?? 200,
      headers: { get: (key) => headers.get(key) ?? null },
      body: {
        getReader() {
          readers.add(reader);
          return reader;
        },
        async cancel() {
          closed = true;
          if (config.closeError) throw config.closeError;
        },
      },
    };
  };
  const packageRoutes = (entries) => {
    routes.clear();
    const commit = "1".repeat(40),
      root = "2".repeat(40),
      tree = [];
    const byDirectory = new Map([["", tree]]),
      directoryShas = new Map([["", root]]);
    for (const entry of entries.filter((entry) => entry.kind === "directory")) {
      const sha = createHash("sha1")
        .update("directory:" + entry.path)
        .digest("hex");
      directoryShas.set(entry.path, sha);
      byDirectory.set(entry.path, []);
    }
    for (const entry of entries) {
      const slash = entry.path.lastIndexOf("/"),
        parent = slash < 0 ? "" : entry.path.slice(0, slash),
        name = entry.path.slice(slash + 1);
      assert.ok(byDirectory.has(parent));
      if (entry.kind === "directory")
        byDirectory
          .get(parent)
          .push({ path: name, type: "tree", mode: "040000", sha: directoryShas.get(entry.path) });
      else {
        const sha = createHash("sha1")
          .update("blob " + entry.content.length + "\0")
          .update(entry.content)
          .digest("hex");
        byDirectory.get(parent).push({
          path: name,
          type: "blob",
          mode: entry.executable ? "100755" : "100644",
          size: entry.content.length,
          sha,
        });
        add("/repos/demo/skills/git/blobs/" + sha, {
          sha,
          size: entry.content.length,
          encoding: "base64",
          content: entry.content.toString("base64"),
        });
      }
    }
    add("/repos/demo/skills/commits/main", { sha: commit, commit: { tree: { sha: root } } });
    for (const [directory, children] of byDirectory) {
      const sha = directoryShas.get(directory);
      add("/repos/demo/skills/git/trees/" + sha, { sha, tree: children, truncated: false });
    }
    return { commit, root };
  };
  return {
    fetch,
    add,
    routes,
    requests,
    packageRoutes,
    modify(value) {
      modify = value;
    },
    assertSettled() {
      assert.equal(readers.size, 0);
    },
  };
}
