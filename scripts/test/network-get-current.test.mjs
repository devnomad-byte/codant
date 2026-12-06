// One NEW S5 A collection; actual GET/policy/DNS/body, never a real endpoint.
import assert from "node:assert/strict";
import test from "node:test";
import { withNetworkGetSource } from "./fixtures/network-get-current-loader.mjs";

const turn = () => new Promise((resolve) => setImmediate(resolve));
const until = async (check) => {
  for (let count = 0; count < 64 && !check(); count++) await turn();
  assert.ok(check(), "bounded S5 original memory event did not arrive");
};
const address = [{ address: "8.8.8.8", family: 4 }];

test("DDD27 S5 A actual fixed GET parsers preserve policy, decoding and original close", async () => {
  await withNetworkGetSource("A", async ({ ports, load, raw }) => {
    const { NetworkAccess } = await load("packages/core/src/sandbox/network-access.ts");
    // Public compatibility export remains the real web-fetch function, not a copied body.
    const { executeWebFetch } = await load("packages/core/src/ant/exec-tools.ts");
    const web = await load("packages/core/src/ant/web-fetch.ts");
    assert.strictEqual(executeWebFetch, web.executeWebFetch);
    const events = [],
      make = async (mode) => {
        const owner = ports.own(
          new NetworkAccess(
            {
              mode,
              ...(mode === "proxy"
                ? { allowedDomains: ["approved.example", "mixed.approved.example"] }
                : {}),
            },
            "user_config",
            () => {},
            (event) => events.push(event),
          ),
        );
        if (owner.proxy) {
          await until(() => ports.state.servers.at(-1)?.ready !== undefined);
          ports.readyServer(ports.state.servers.at(-1).server);
        }
        await owner.ready;
        await turn();
        return owner;
      };
    const stop = async (owner) => {
      owner.close();
      const pending = owner.drain();
      await turn();
      if (owner.proxy)
        ports.completeServerClose(ports.state.servers.find((row) => !row.closed).server);
      await pending;
      assert.equal(owner.state, "closed");
    };
    const start = async (owner, url) => {
      const lookupAt = ports.state.lookups.length,
        requestAt = ports.state.requests.length;
      const pending = executeWebFetch({ url }, undefined, { network: owner, assertCurrent() {} });
      await until(() => ports.state.lookups.length === lookupAt + 1);
      assert.equal(owner.snapshot.pendingDns, 1, "same shared DNS lookup must count once");
      ports.resolveLookup(lookupAt, address);
      await until(() => ports.state.requests.length === requestAt + 1);
      return { pending, record: ports.state.requests[requestAt], lookupAt };
    };
    const finish = async (started) => {
      await until(() => started.record.socket.destroyed);
      ports.confirmSocketClose(started.record.socket);
      await turn();
      const result = await started.pending;
      assert.equal(result.readFailure, undefined);
      assert.equal(ports.state.lookups.length, started.lookupAt + 1, "no second resolver");
      return result;
    };

    assert.equal((await executeWebFetch({ url: "http://approved.example/" })).isError, true);
    const off = await make("off");
    assert.equal(
      (
        await executeWebFetch({ url: "http://approved.example/" }, undefined, {
          network: off,
          assertCurrent() {},
        })
      ).isError,
      true,
    );
    assert.equal(ports.state.lookups.length, 0);
    assert.equal(ports.state.requests.length, 0);
    await stop(off);

    const proxy = await make("proxy");
    const decoded = await start(proxy, "http://approved.example/compressed?q=1#discard");
    assert.equal(decoded.record.options.path, "/compressed?q=1");
    ports.respond(
      decoded.record,
      "200 OK",
      { "content-type": "text/plain", "content-encoding": "deflate" },
      Buffer.from("cb48cdc9c90700", "hex"),
    );
    assert.equal((await finish(decoded)).output, "hello");
    assert.equal(ports.state.decoders.length, 1);
    const bodySource = raw.get("packages/core/src/sandbox/network-get-body.ts");
    assert.match(bodySource, /codings\.length > 5/u);
    assert.match(bodySource, /createInflateRaw/u);
    assert.match(bodySource, /createBrotliDecompress/u);
    assert.match(bodySource, /codings\.reverse\(\)/u);

    const secure = await start(proxy, "https://approved.example/secure");
    const tls = ports.state.connections.at(-1).options;
    assert.equal(tls.host, "8.8.8.8");
    assert.equal(tls.servername, "approved.example");
    assert.equal(tls.rejectUnauthorized, true);
    assert.equal(
      tls.checkServerIdentity("8.8.8.8", { subjectaltname: "DNS:approved.example" }),
      undefined,
    );
    assert.ok(
      tls.checkServerIdentity("approved.example", {
        subjectaltname: "DNS:wrong.example",
      }) instanceof Error,
    );
    ports.respond(
      secure.record,
      "200 OK",
      { "content-type": "text/plain" },
      Buffer.from("secure memory"),
    );
    assert.equal((await finish(secure)).output, "secure memory");

    const redirect = await start(proxy, "http://approved.example/redirect");
    ports.respond(redirect.record, "302 Found", { location: "/new-target" }, Buffer.alloc(0));
    const redirected = await finish(redirect);
    assert.match(redirected.output, /独立请求并授权新 URL/u);
    assert.match(redirected.output, /http:\/\/approved\.example\/new-target/u);
    const requestCount = ports.state.requests.length;
    await turn();
    assert.equal(ports.state.requests.length, requestCount);

    const large = await start(proxy, "http://approved.example/large");
    ports.respond(
      large.record,
      "200 OK",
      { "content-type": "text/plain" },
      Buffer.from("界".repeat(23000)),
    );
    const limited = await finish(large),
      prefix = limited.output.split("\n[已截断")[0];
    assert.equal(Buffer.byteLength(prefix), 65535);
    assert.equal(prefix, "界".repeat(21845));
    assert.match(limited.output, /64KiB/u);
    assert.equal(limited.output.includes("�"), false);

    const mixedAt = ports.state.lookups.length;
    const mixed = executeWebFetch({ url: "http://mixed.approved.example/" }, undefined, {
      network: proxy,
      assertCurrent() {},
    });
    await until(() => ports.state.lookups.length === mixedAt + 1);
    ports.resolveLookup(mixedAt, [...address, { address: "169.254.169.254", family: 4 }]);
    assert.equal((await mixed).isError, true);
    assert.equal(ports.state.requests.length, requestCount + 1);
    assert.ok(
      events.some((event) => event.host === "mixed.approved.example" && event.decision === "deny"),
    );

    // Logical drain timeout retains this exact original unresolved DNS promise/slot.
    const lateAt = ports.state.lookups.length;
    const late = proxy
      .get("http://approved.example/late", { assertCurrent() {} })
      .catch((cause) => cause);
    await until(() => ports.state.lookups.length === lateAt + 1);
    assert.equal(proxy.snapshot.pendingDns, 1);
    proxy.close();
    const draining = proxy.drain().catch((cause) => cause);
    await turn();
    ports.completeServerClose(ports.state.servers.find((row) => !row.closed).server);
    ports.clock.advance(2000);
    await turn();
    assert.ok((await draining) instanceof Error);
    assert.equal(proxy.state, "close_failed");
    assert.equal(proxy.snapshot.pendingDns, 1);
    const beforeLate = ports.state.requests.length;
    ports.resolveLookup(lateAt, address);
    await late;
    await turn();
    await proxy.drain();
    assert.equal(proxy.state, "closed");
    assert.equal(ports.state.requests.length, beforeLate, "late DNS must not open a new socket");

    const full = await make("full");
    const stalled = await start(full, "http://approved.example/stall");
    ports.respond(
      stalled.record,
      "200 OK",
      { "content-type": "text/plain" },
      Buffer.from("prefix"),
      false,
    );
    await turn();
    ports.clock.advance(30000);
    await turn();
    const timedOut = await finish(stalled);
    assert.match(timedOut.output, /获取超时（30s）/u);
    await stop(full);
    assert.equal(ports.clock.pending, 0);
    assert.ok(events.filter((event) => event.decision === "allow").length >= 5);
  });
});
