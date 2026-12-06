/** DDD27：沙箱网络代理——域名决策纯函数+CONNECT 隧道端到端（本地 socket，零外网）。 */
import { createServer, connect as tcpConnect, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { decideDomain, HttpConnectProxy } from "../src/sandbox/network-proxy.js";

const servers: Server[] = [];
const proxies: HttpConnectProxy[] = [];
const sockets: Socket[] = [];
function own(socket: Socket): Socket {
  sockets.push(socket);
  socket.on("error", (error: NodeJS.ErrnoException) => {
    expect(error.code).toBe("ECONNRESET");
  });
  return socket;
}
afterEach(async () => {
  const closing = proxies.splice(0);
  for (const proxy of closing) proxy.close();
  await Promise.all(
    sockets.splice(0).map((socket) => {
      if (socket.closed) return;
      const closed = new Promise<void>((resolve) => socket.once("close", resolve));
      socket.destroy();
      return closed;
    }),
  );
  await Promise.all(closing.map((proxy) => proxy.drain()));
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

describe("W-N1 decideDomain 纯函数", () => {
  it("空allow默认拒绝；黑名单命中（含子域）拒绝；回环不自动授权", () => {
    const policy = { deniedDomains: ["evil.com"] };
    expect(decideDomain("api.example.com", policy)).toEqual({
      decision: "deny",
      reason: "not_allowed",
    });
    expect(decideDomain("evil.com", policy).decision).toBe("deny");
    expect(decideDomain("sub.evil.com", policy).decision).toBe("deny");
    expect(
      decideDomain("notevil.com", { ...policy, allowedDomains: ["notevil.com"] }).decision,
    ).toBe("allow"); // 后缀不误伤
    expect(decideDomain("localhost", policy).decision).toBe("deny");
  });

  it("白名单模式：命中放行；不在白名单拒绝；回环仍需精确授权", () => {
    const policy = { allowedDomains: ["github.com", "api.openai.com"] };
    expect(decideDomain("github.com", policy).decision).toBe("allow");
    expect(decideDomain("api.github.com", policy).decision).toBe("allow"); // 子域
    expect(decideDomain("random.org", policy).decision).toBe("deny");
    expect(decideDomain("notgithub.com", policy).decision).toBe("deny");
    expect(decideDomain("localhost", policy).decision).toBe("deny");
  });

  it("黑名单优先于白名单；legacy allowLoopback不能授予回环权限", () => {
    const policy = { allowedDomains: ["good.com"], deniedDomains: ["good.com"] };
    expect(decideDomain("good.com", policy).decision).toBe("deny");
    const noLoop = { allowedDomains: ["a.com"], allowLoopback: false };
    expect(decideDomain("localhost", noLoop).decision).toBe("deny");
    expect(decideDomain("localhost", { ...noLoop, allowLoopback: true }).decision).toBe("deny");
  });
});

describe("W-N2 CONNECT 隧道端到端（本地回环假目标）", () => {
  it("白名单内 CONNECT：隧道建立、数据双向转发", async () => {
    // 自有假目标；可信规则只授予这个精确IP与随机端口。
    const target = createServer((socket) => {
      own(socket).write("HELLO-FROM-TARGET");
      socket.on("data", (chunk: Buffer) => socket.write(chunk));
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    servers.push(target);
    const targetPort = (target.address() as { port: number }).port;

    const proxy = new HttpConnectProxy({ policy: { allowedDomains: [`127.0.0.1:${targetPort}`] } });
    const port = await proxy.listen();
    const events: string[] = [];
    // 同一精确目标授权的另一原owner验证决策观察。
    const observed = new HttpConnectProxy({
      policy: { allowedDomains: [`127.0.0.1:${targetPort}`] },
      onEvent: (e) => events.push(`${e.host}:${e.decision}`),
    });
    const observedPort = await observed.listen();
    proxies.push(proxy, observed);

    // 经代理 CONNECT 目标
    const client = tcpConnect({ host: "127.0.0.1", port }, () => {
      client.write(
        `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`,
      );
    });
    own(client);
    const data = await new Promise<string>((resolve) => {
      let buf = "";
      client.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("HELLO-FROM-TARGET")) resolve(buf);
      });
    });
    expect(data).toContain("200 Connection Established");
    expect(data).toContain("HELLO-FROM-TARGET");
    const echoed = new Promise<string>((resolve) =>
      client.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8"))),
    );
    client.write("SECOND-TUNNEL-PAYLOAD");
    expect(await echoed).toBe("SECOND-TUNNEL-PAYLOAD");
    client.end();

    // 观察者实例验证决策事件
    const client2 = tcpConnect({ host: "127.0.0.1", port: observedPort }, () => {
      client2.write(
        `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`,
      );
    });
    own(client2);
    await new Promise<void>((resolve) => {
      client2.on("data", () => resolve());
      client2.on("close", () => resolve());
      setTimeout(resolve, 200);
    });
    client2.end();
    expect(events.some((e) => e.startsWith("127.0.0.1:allow"))).toBe(true);
    proxy.close();
    observed.close();
  }, 10_000);

  it("黑名单 CONNECT：403 拒绝（不建隧道）", async () => {
    const target = createServer((socket) => own(socket).write("SHOULD-NOT-REACH"));
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    servers.push(target);
    const targetPort = (target.address() as { port: number }).port;

    const proxy = new HttpConnectProxy({
      policy: { allowedDomains: [`blocked.test:${targetPort}`], deniedDomains: ["blocked.test"] },
    });
    const port = await proxy.listen();
    proxies.push(proxy);
    const client = tcpConnect({ host: "127.0.0.1", port }, () => {
      client.write(
        `CONNECT blocked.test:${targetPort} HTTP/1.1\r\nHost: blocked.test:${targetPort}\r\n\r\n`,
      );
    });
    own(client);
    const data = await new Promise<string>((resolve) => {
      let buf = "";
      client.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("403") || buf.includes("SHOULD")) resolve(buf);
      });
    });
    expect(data).toContain("403");
    expect(data).not.toContain("SHOULD-NOT-REACH");
    client.end();
    proxy.close();
  }, 10_000);

  it("envOverrides：HTTP(S)_PROXY/ALL_PROXY/NO_PROXY", async () => {
    const proxy = new HttpConnectProxy({ policy: {} });
    const port = await proxy.listen();
    proxies.push(proxy);
    const env = proxy.envOverrides();
    expect(env.HTTP_PROXY).toBe(`http://127.0.0.1:${port}`);
    expect(env.HTTPS_PROXY).toBe(`http://127.0.0.1:${port}`);
    expect(env.ALL_PROXY).toBe(`http://127.0.0.1:${port}`);
    expect(env.NO_PROXY).toBe("");
    expect(env.no_proxy).toBe("");
    proxy.close();
  });
});
