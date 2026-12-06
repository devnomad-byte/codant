// Only NEW S2 A. No prior S1 body or historical pin is changed or rerun.
import assert from "node:assert/strict";
import test from "node:test";
import { withNetworkTransportSource } from "./fixtures/network-transport-loader.mjs";

const turn = async () => {
  await new Promise((resolve) => process.nextTick(resolve));
  for (let count = 0; count < 8; count++) await Promise.resolve();
};
const reason = (expected) => (error) => error?.reason === expected;
const publicAddress = [{ address: "8.8.8.8", family: 4 }];
const written = (socket) => Buffer.concat(socket.record.writes);

test("DDD27 S2 A actual HTTP/CONNECT parsers preserve target headers and bytes", async () => {
  await withNetworkTransportSource(async ({ ports, load }) => {
    const { HttpConnectProxy } = await load("packages/core/src/sandbox/network-proxy.ts");
    const events = [];
    const proxy = new HttpConnectProxy({
      port: 4321,
      policy: {
        allowedDomains: [
          "approved.example",
          "mixed.approved.example",
          "[2001:4860:4860::8888]:443",
        ],
      },
      onEvent: (event) => {
        assert.ok(events.length < 8);
        events.push(event);
      },
    });
    const originalListen = proxy.listen();
    assert.strictEqual(proxy.listen(), originalListen);
    await turn();
    const server = ports.state.servers[0].server;
    ports.readyServer(server);
    assert.equal(await originalListen, 4321);
    assert.equal(server.maxHeadersCount, 101);
    assert.equal(proxy.envOverrides().NO_PROXY, "");

    const client = ports.accept(server, "two sequential HTTP requests");
    let originalCloseObservers;
    for (let index = 0; index < 2; index++) {
      client.feed(
        Buffer.from(
          "GET http://approved.example/item?fixture=" +
            index +
            " HTTP/1.1\r\n" +
            "Host: approved.example\r\nContent-Length: 4\r\nAuthorization: Bearer fixture\r\n" +
            "Proxy-Authorization: Basic fixture\r\nConnection: keep-alive, x-fixture-hop\r\nX-Fixture-Hop: removed\r\n\r\nping",
        ),
      );
      await turn();
      assert.equal(ports.state.lookups.length, index + 1);
      ports.resolveLookup(index, publicAddress);
      await turn();
      const original = ports.state.requests[index],
        upstream = ports.state.connections[index].socket;
      assert.equal(original.options.hostname, "8.8.8.8");
      assert.equal(original.options.family, 4);
      assert.equal(original.options.path, "/item?fixture=" + index);
      assert.equal(original.options.headers.host, "approved.example");
      assert.equal(original.options.headers.authorization, "Bearer fixture");
      for (const name of ["proxy-authorization", "connection", "x-fixture-hop"])
        assert.equal(Object.hasOwn(original.options.headers, name), false);
      ports.connectReady(index);
      await turn();
      const requestBytes = written(upstream).toString("latin1");
      assert.ok(requestBytes.startsWith("GET /item?fixture=" + index + " HTTP/1.1\r\n"));
      assert.match(requestBytes, /host: approved\.example\r\n/iu);
      assert.ok(requestBytes.endsWith("\r\n\r\nping"));
      upstream.feed(
        Buffer.from(
          "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n" +
            "Connection: close, x-fixture-response-hop\r\nX-Fixture-Response-Hop: removed\r\n\r\npong",
        ),
      );
      await turn();
      assert.equal(upstream.destroyed, true);
      ports.confirmSocketClose(upstream);
      await turn();
      assert.equal(original.closed, true);
      assert.equal(proxy.snapshot.upstreams, 0);
      assert.equal(client.destroyed, false);
      if (index === 0) originalCloseObservers = client.listenerCount("close");
      else assert.equal(client.listenerCount("close"), originalCloseObservers);
    }
    assert.equal(
      [
        ...written(client)
          .toString("latin1")
          .matchAll(/HTTP\/1\.1 200 OK/gu),
      ].length,
      2,
    );
    assert.equal(written(client).toString("latin1").includes("x-fixture-response-hop"), false);

    const tunnel = ports.accept(server, "fragmented IPv6 CONNECT with early TLS bytes");
    const headers = Buffer.from(
      "CONNECT [2001:4860:4860::8888]:443 HTTP/1.1\r\nHost: [2001:4860:4860::8888]:443\r\n\r\n",
    );
    const head = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x03, 0x41, 0x42, 0x43]);
    tunnel.feed(headers.subarray(0, 21));
    await turn();
    assert.equal(ports.state.connections.length, 2);
    tunnel.feed(Buffer.concat([headers.subarray(21), head]));
    await turn();
    const connect = ports.state.connections[2],
      upstream = connect.socket;
    assert.deepEqual(connect.options, {
      host: "2001:4860:4860::8888",
      family: 6,
      port: 443,
      allowHalfOpen: true,
    });
    assert.equal(tunnel.allowHalfOpen, true);
    assert.equal(ports.state.lookups.length, 2);
    assert.equal(written(tunnel).length, 0);
    ports.connectReady(2);
    await turn();
    assert.equal(written(tunnel).toString("latin1"), "HTTP/1.1 200 Connection Established\r\n\r\n");
    assert.deepEqual(written(upstream), head);
    const tail = Buffer.from([0x44, 0x45]);
    tunnel.feed(tail);
    tunnel.feed(null);
    await turn();
    assert.deepEqual(written(upstream), Buffer.concat([head, tail]));
    assert.equal(upstream.writableEnded, true);
    assert.equal(tunnel.writableEnded, false);
    const reply = Buffer.from([0x17, 0x03, 0x03, 0x46]);
    upstream.feed(reply);
    await turn();
    assert.ok(written(tunnel).subarray(-reply.length).equals(reply));

    const invalidHeaders = [
      "GET http://approved.example/ HTTP/1.1\r\nHost: other.example\r\n\r\n",
      "GET http://approved.example/ HTTP/1.1\r\nHost: approved.example\r\nHost: approved.example\r\n\r\n",
      "GET http://approved.example/ HTTP/1.1\r\nHost: approved.example\r\n" +
        Array.from({ length: 100 }, (_, index) => "X-Fixture-" + index + ": v\r\n").join("") +
        "\r\n",
    ];
    for (let index = 0; index < invalidHeaders.length; index++) {
      const rejected = ports.accept(server, "invalid original headers " + index),
        bytes = Buffer.from(invalidHeaders[index]);
      rejected.feed(bytes.subarray(0, 43));
      await turn();
      rejected.feed(bytes.subarray(43));
      await turn();
      assert.match(written(rejected).toString("latin1"), /^HTTP\/1\.1 403 Forbidden\r\n/u);
      assert.ok(written(rejected).toString("latin1").endsWith("\r\n\r\n"));
      assert.equal(ports.state.lookups.length, 2);
      assert.equal(ports.state.requests.length, 2);
      assert.equal(ports.state.connections.length, 3);
    }

    const rejected = ports.accept(server, "mixed DNS CONNECT complete denial");
    rejected.feed(
      Buffer.from(
        "CONNECT mixed.approved.example:443 HTTP/1.1\r\nHost: mixed.approved.example:443\r\n\r\n",
      ),
    );
    await turn();
    ports.resolveLookup(2, [...publicAddress, { address: "127.0.0.1", family: 4 }]);
    await turn();
    assert.equal(
      written(rejected).toString("latin1"),
      "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
    assert.equal(rejected.writableEnded, true);
    assert.equal(rejected.destroyed, false);
    assert.equal(ports.state.connections.length, 3);
    assert.equal(events.at(-1).reason, "private_address");

    const originalDrain = proxy.drain();
    assert.strictEqual(proxy.drain(), originalDrain);
    assert.equal(proxy.snapshot.state, "closing");
    for (const original of ports.state.sockets)
      if (!original.record.closed) ports.confirmSocketClose(original);
    ports.completeServerClose(server);
    await turn();
    await originalDrain;
    assert.equal(proxy.snapshot.state, "closed");
    assert.equal(proxy.port, 0);
    assert.equal(Object.keys(proxy.envOverrides()).length, 0);
    assert.equal(ports.state.loaded.size, 5);
  });
});

test("DDD27 S2 A original queries and server/socket close survive logical deadlines", async () => {
  await withNetworkTransportSource(async ({ ports, load }) => {
    const policy = await load("packages/core/src/sandbox/network-policy.ts");
    const { NetworkDns } = await load("packages/core/src/sandbox/network-dns.ts");
    const rules = policy.createNetworkPolicy({ allowedDomains: ["approved.example"] });
    const mixed = new NetworkDns(rules);
    const rejectedMixed = assert.rejects(
      mixed.resolve("approved.example", 443, 3000),
      reason("private_address"),
    );
    await turn();
    ports.resolveLookup(0, [...publicAddress, { address: "127.0.0.1", family: 4 }]);
    await rejectedMixed;
    assert.equal(mixed.pending, 0);
    mixed.close();
    await mixed.drain();

    const original = new NetworkDns(rules);
    const queries = Array.from({ length: 8 }, () =>
      original.resolve("approved.example", 443, 3000),
    );
    const outcomes = Promise.allSettled(queries);
    await turn();
    assert.equal(original.pending, 8);
    assert.equal(ports.state.lookups.length, 9);
    await assert.rejects(original.resolve("approved.example", 443, 3000), reason("dns_capacity"));
    ports.clock.advance(5000);
    assert.ok(
      (await outcomes).every(
        (row) => row.status === "rejected" && row.reason.reason === "dns_timeout",
      ),
    );
    const firstCause = original.failure;
    assert.equal(firstCause.reason, "dns_timeout");
    assert.equal(original.pending, 8);
    await assert.rejects(original.resolve("approved.example", 443, 3000), reason("dns_capacity"));
    assert.equal(ports.state.lookups.length, 9);

    const firstDrain = original.drain();
    assert.strictEqual(original.drain(), firstDrain);
    const unconfirmed = assert.rejects(firstDrain, reason("dns_close_unconfirmed"));
    ports.clock.advance(2000);
    await unconfirmed;
    assert.equal(original.pending, 8);
    assert.strictEqual(original.failure, firstCause);
    await assert.rejects(original.resolve("approved.example", 443, 3000), reason("closing"));
    for (let index = 1; index <= 8; index++) ports.resolveLookup(index, publicAddress);
    await turn();
    assert.equal(original.pending, 0);
    assert.strictEqual(original.failure, firstCause);
    await original.drain();
    assert.equal(ports.state.lookups.length, 9);

    const { ProxyResources } = await load("packages/core/src/sandbox/proxy-resources.ts");
    const server = ports.createServer();
    const resources = new ProxyResources(server);
    const originalListen = new Promise((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve(server.address().port)),
    );
    resources.listening(originalListen);
    const client = ports.socket("original client");
    resources.ownClient(client);
    const finish = resources.begin(client);
    assert.equal(typeof finish, "function");
    const request = resources.openRequest((ownSocket) =>
      ports.request({
        hostname: "8.8.8.8",
        family: 4,
        port: 80,
        method: "GET",
        path: "/owner",
        headers: { host: "approved.example" },
        maxHeaderSize: 16384,
        createConnection: () => ownSocket(ports.connect({ host: "8.8.8.8", family: 4, port: 80 })),
      }),
    );
    const upstream = ports.state.connections[0].socket;
    await turn();
    assert.strictEqual(request.socket, upstream);
    // A real ClientRequest close event cannot refund its still-owned physical socket.
    request.emit("close");
    assert.equal(resources.upstreams, 1);
    resources.close();
    finish();
    assert.equal(client.destroyed, true);
    assert.equal(upstream.destroyed, true);
    assert.equal(resources.clients, 1);
    assert.equal(resources.upstreams, 1);
    assert.equal(ports.state.servers[0].closeCalls.length, 0);
    const closeAttempt = resources.drain();
    assert.strictEqual(resources.drain(), closeAttempt);
    const unknownClose = assert.rejects(
      closeAttempt,
      (error) => error.name === "ProxyCloseFailure",
    );
    ports.clock.advance(2000);
    await unknownClose;
    const closeCause = resources.failure;
    assert.equal(resources.state, "close_failed");
    assert.equal(resources.clients, 1);
    assert.equal(resources.upstreams, 1);

    ports.readyServer(server);
    await originalListen;
    await turn();
    ports.completeServerClose(server, new Error("finite original close callback failure"));
    assert.equal(resources.state, "close_failed");
    const reconfirm = resources.drain();
    ports.confirmSocketClose(client);
    await turn();
    assert.equal(resources.clients, 0);
    assert.equal(resources.upstreams, 1);
    ports.confirmSocketClose(upstream);
    await turn();
    assert.equal(resources.upstreams, 0);
    assert.equal(resources.state, "close_failed");
    ports.completeServerClose(server);
    await reconfirm;
    assert.equal(resources.state, "closed");
    assert.strictEqual(resources.failure, closeCause);
    let reopened = 0;
    assert.throws(() =>
      resources.openSocket(() => {
        reopened++;
        return client;
      }),
    );
    assert.equal(reopened, 0);
    assert.equal(ports.state.servers.length, 1);
    assert.equal(ports.state.sockets.length, 2);
    assert.equal(ports.state.loaded.size, 3);
  });
});
