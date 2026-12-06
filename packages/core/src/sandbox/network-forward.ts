/** Actual Node HTTP/CONNECT forwarding; every upstream uses a policy-approved numeric address. */
import {
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import type { Readable } from "node:stream";
import { normalizeNetworkRule, type NetworkDecision } from "./network-policy.js";
import { NetworkDnsFailure, type NetworkDns } from "./network-dns.js";
import type { ProxyResources } from "./proxy-resources.js";

interface Target {
  readonly host: string;
  readonly port: number;
  readonly path?: string;
}
function authority(value: string, defaultPort: number): Target {
  const rule = normalizeNetworkRule(value);
  return { host: rule.host, port: rule.port ?? defaultPort };
}
function targetOf(message: IncomingMessage, tunnel: boolean): Target {
  if (message.rawHeaders.length / 2 > 100) throw new NetworkDnsFailure("header_count");
  const hosts: string[] = [];
  for (let at = 0; at < message.rawHeaders.length; at += 2)
    if (message.rawHeaders[at]?.toLowerCase() === "host")
      hosts.push(message.rawHeaders[at + 1] ?? "");
  if (hosts.length !== 1) throw new NetworkDnsFailure("host_header");
  const value = message.url ?? "";
  let target: Target;
  if (tunnel) {
    const rule = normalizeNetworkRule(value);
    if (rule.port === undefined || (rule.host.includes(":") && !value.startsWith("[")))
      throw new NetworkDnsFailure("connect_authority");
    target = { host: rule.host, port: rule.port };
  } else {
    const match = /^http:\/\/([^/?#]+)(?:[/?]|$)/iu.exec(value);
    if (!match || value.includes("#") || value.includes("\\") || /[\x00-\x20\x7f]/u.test(value))
      throw new NetworkDnsFailure("http_target");
    target = authority(match[1] ?? "", 80);
    const url = new URL(value);
    if (url.protocol !== "http:" || url.username || url.password)
      throw new NetworkDnsFailure("http_target");
    target = { ...target, path: url.pathname + url.search };
  }
  const host = authority(hosts[0] ?? "", tunnel ? 443 : 80);
  if (host.host !== target.host || host.port !== target.port)
    throw new NetworkDnsFailure("host_conflict");
  return target;
}
function forwardedHeaders(message: IncomingMessage): OutgoingHttpHeaders {
  const connection = message.headers.connection;
  const tokens = (Array.isArray(connection) ? connection.join(",") : (connection ?? ""))
    .split(",")
    .map((value) => value.trim().toLowerCase());
  const removed = new Set([
    "connection",
    "proxy-connection",
    "proxy-authorization",
    "proxy-authenticate",
    "keep-alive",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    ...tokens,
  ]);
  return Object.fromEntries(
    Object.entries(message.headers).filter(([name]) => !removed.has(name.toLowerCase())),
  );
}
function hostHeader(target: Target): string {
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  return target.port === 80 ? host : `${host}:${target.port}`;
}
function countBytes(stream: Readable, maximum: number, abort: () => void, initial = 0): void {
  let bytes = initial;
  const measure = (chunk: Buffer): void => {
    bytes += chunk.length;
    if (bytes > maximum) abort();
  };
  stream.on("data", measure);
  stream.once("close", () => stream.removeListener("data", measure));
}
export class ProxyForwarder {
  readonly #dns: NetworkDns;
  readonly #resources: ProxyResources;
  readonly #port: () => number;
  readonly #onEvent:
    ((event: NetworkDecision & { host: string; port: number }) => void) | undefined;
  constructor(
    dns: NetworkDns,
    resources: ProxyResources,
    port: () => number,
    onEvent?: (event: NetworkDecision & { host: string; port: number }) => void,
  ) {
    this.#dns = dns;
    this.#resources = resources;
    this.#port = port;
    this.#onEvent = onEvent;
  }
  #notice(target: Target, decision: NetworkDecision): void {
    if (!this.#resources.closing)
      this.#onEvent?.({
        host: target.host,
        port: target.port,
        decision: decision.decision,
        reason: decision.reason,
      });
  }
  http(message: IncomingMessage, response: ServerResponse): void {
    void this.#http(message, response).catch(() => this.#resources.destroy(message.socket));
  }
  async #http(message: IncomingMessage, response: ServerResponse): Promise<void> {
    const client = message.socket;
    const finish = this.#resources.begin(client);
    if (!finish) {
      this.#resources.destroy(client);
      return;
    }
    message.pause();
    let target: Target | undefined;
    let upstream: ReturnType<typeof httpRequest> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let headerTimer: ReturnType<typeof setTimeout> | undefined;
    let done = false,
      replyFinished = false,
      upstreamClosed = false;
    const complete = (): void => {
      if (done || !replyFinished || !upstreamClosed) return;
      done = true;
      client.removeListener("close", abort);
      if (timer !== undefined) clearTimeout(timer);
      if (headerTimer !== undefined) clearTimeout(headerTimer);
      finish();
    };
    const abort = (): void => {
      if (done) return;
      done = true;
      client.removeListener("close", abort);
      if (timer !== undefined) clearTimeout(timer);
      if (headerTimer !== undefined) clearTimeout(headerTimer);
      if (upstream) this.#resources.destroy(upstream);
      this.#resources.destroy(client);
      finish();
    };
    client.once("close", abort);
    message.once("error", abort);
    response.once("error", abort);
    response.once("finish", () => {
      replyFinished = true;
      complete();
    });
    try {
      target = targetOf(message, false);
      timer = setTimeout(abort, 30000);
      timer.unref();
      const destination = await this.#dns.resolve(target.host, target.port, this.#port());
      if (this.#resources.closing || client.destroyed || done) {
        abort();
        return;
      }
      this.#notice(target, { decision: "allow", reason: "allowed" });
      const headers = forwardedHeaders(message);
      headers.host = hostHeader(target);
      headerTimer = setTimeout(abort, 5000);
      headerTimer.unref();
      upstream = this.#resources.openRequest((ownSocket) =>
        httpRequest({
          hostname: destination.address,
          family: destination.family,
          port: destination.port,
          method: message.method ?? "GET",
          path: target?.path ?? "/",
          headers,
          maxHeaderSize: 16384,
          createConnection: () =>
            ownSocket(
              netConnect({
                host: destination.address,
                family: destination.family,
                port: destination.port,
              }),
            ),
        }),
      );
      upstream.maxHeadersCount = 101;
      upstream.once("socket", (socket: Socket) => {
        const expectingHeaders = (): void => {
          if (done) return;
          if (headerTimer !== undefined) clearTimeout(headerTimer);
          headerTimer = setTimeout(abort, 5000);
          headerTimer.unref();
        };
        if (socket.connecting) socket.once("connect", expectingHeaders);
        else expectingHeaders();
      });
      upstream.once("upgrade", abort);
      upstream.once("close", () => {
        upstreamClosed = true;
        complete();
      });
      upstream.once("error", abort);
      upstream.once("response", (incoming: IncomingMessage) => {
        if (headerTimer !== undefined) clearTimeout(headerTimer);
        headerTimer = undefined;
        if (done || this.#resources.closing || incoming.rawHeaders.length / 2 > 100) {
          abort();
          return;
        }
        try {
          response.writeHead(incoming.statusCode ?? 502, forwardedHeaders(incoming));
          countBytes(incoming, 64 * 1024 * 1024, abort);
          incoming.once("error", abort);
          incoming.once("aborted", abort);
          incoming.pipe(response);
        } catch {
          abort();
        }
      });
      countBytes(message, 64 * 1024 * 1024, abort);
      message.pipe(upstream);
      message.resume();
    } catch (error) {
      if (done) return;
      if (timer !== undefined) clearTimeout(timer);
      if (headerTimer !== undefined) clearTimeout(headerTimer);
      if (upstream) this.#resources.destroy(upstream);
      done = true;
      client.removeListener("close", abort);
      finish();
      if (target)
        this.#notice(target, {
          decision: "deny",
          reason: error instanceof NetworkDnsFailure ? error.reason : "upstream_unavailable",
        });
      if (this.#resources.closing || client.destroyed) {
        this.#resources.destroy(client);
        return;
      }
      response.writeHead(error instanceof NetworkDnsFailure ? 403 : 502, {
        Connection: "close",
        "Content-Length": "0",
      });
      response.end();
    }
  }

  connect(message: IncomingMessage, client: Socket, head: Buffer): void {
    void this.#connect(message, client, head).catch(() => this.#resources.destroy(client));
  }
  async #connect(message: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    const finish = this.#resources.begin(client);
    if (!finish) {
      this.#resources.destroy(client);
      return;
    }
    client.pause();
    let target: Target | undefined;
    let upstream: Socket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false,
      established = false,
      rejecting = false;
    const stop = (): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      if (upstream) this.#resources.destroy(upstream);
      this.#resources.destroy(client);
      finish();
    };
    const deny = (status: string): void => {
      if (done || rejecting) return;
      if (established || client.destroyed || this.#resources.closing) {
        stop();
        return;
      }
      rejecting = true;
      if (timer !== undefined) clearTimeout(timer);
      if (upstream) this.#resources.destroy(upstream);
      timer = setTimeout(stop, 5000);
      timer.unref();
      try {
        client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      } catch {
        stop();
      }
    };
    client.once("close", stop);
    try {
      target = targetOf(message, true);
      if (head.length > 256 * 1024 * 1024) throw new NetworkDnsFailure("tunnel_bytes");
      const destination = await this.#dns.resolve(target.host, target.port, this.#port());
      if (this.#resources.closing || client.destroyed || done) {
        stop();
        return;
      }
      this.#notice(target, { decision: "allow", reason: "allowed" });
      upstream = this.#resources.openSocket(() =>
        netConnect({
          host: destination.address,
          family: destination.family,
          port: destination.port,
          allowHalfOpen: true,
        }),
      );
      timer = setTimeout(stop, 5000);
      timer.unref();
      const connected = upstream;
      connected.once("close", () => {
        if (!rejecting) stop();
      });
      connected.once("error", () => deny("502 Bad Gateway"));
      connected.once("connect", () => {
        try {
          if (done || this.#resources.closing || client.destroyed) {
            stop();
            return;
          }
          established = true;
          if (timer !== undefined) clearTimeout(timer);
          timer = undefined;
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          client.setTimeout(120000, stop);
          connected.setTimeout(120000, stop);
          connected.pause();
          countBytes(client, 256 * 1024 * 1024, stop, head.length);
          countBytes(connected, 256 * 1024 * 1024, stop);
          const pipe = (): void => {
            if (done || this.#resources.closing) {
              stop();
              return;
            }
            try {
              client.pipe(connected);
              connected.pipe(client);
              client.resume();
            } catch {
              stop();
            }
          };
          if (head.length > 0 && !connected.write(head)) connected.once("drain", pipe);
          else pipe();
        } catch {
          stop();
        }
      });
    } catch (error) {
      try {
        if (target)
          this.#notice(target, {
            decision: "deny",
            reason: error instanceof NetworkDnsFailure ? error.reason : "upstream_unavailable",
          });
      } finally {
        deny(error instanceof NetworkDnsFailure ? "403 Forbidden" : "502 Bad Gateway");
      }
    }
  }
}
