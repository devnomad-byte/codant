/** Local HTTP/CONNECT parser consuming one immutable trusted destination policy. */
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import {
  createNetworkPolicy,
  decideNetworkTarget,
  type NetworkPolicyInput,
  type NetworkDecision,
  type NormalizedNetworkPolicy,
} from "./network-policy.js";
import { NetworkDns } from "./network-dns.js";
import { ProxyResources } from "./proxy-resources.js";
import { ProxyForwarder } from "./network-forward.js";

export interface NetworkPolicy extends NetworkPolicyInput {
  /** Legacy compatibility field; it grants no loopback exception. */
  readonly allowLoopback?: boolean;
}
export interface ProxyEvent {
  readonly host: string;
  readonly port: number;
  readonly decision: "allow" | "deny";
  readonly reason: string;
}
export function decideDomain(host: string, policy: NetworkPolicy, port = 443): NetworkDecision {
  try {
    return decideNetworkTarget(createNetworkPolicy(policy), host, port);
  } catch {
    return { decision: "deny", reason: "invalid_policy" };
  }
}
export interface ProxyOptions {
  readonly port?: number;
  readonly policy: NetworkPolicy;
  readonly dns?: NetworkDns;
  onEvent?: (event: ProxyEvent) => void;
}
export interface ProxySnapshot {
  readonly state: "idle" | "listening" | "ready" | "failed" | "closing" | "close_failed" | "closed";
  readonly port: number;
  readonly clients: number;
  readonly upstreams: number;
  readonly pendingDns: number;
}
export class HttpConnectProxy {
  readonly #policy: NormalizedNetworkPolicy;
  readonly #server: Server;
  readonly #dns: NetworkDns;
  readonly #resources: ProxyResources;
  readonly #forward: ProxyForwarder;
  readonly #requestedPort: number;
  #actualPort = 0;
  #failure: unknown;
  #listening: Promise<number> | undefined;
  #draining: Promise<void> | undefined;

  constructor(options: ProxyOptions) {
    const policy = createNetworkPolicy(options.policy);
    this.#policy = policy;
    this.#requestedPort = options.port ?? 0;
    if (
      !Number.isInteger(this.#requestedPort) ||
      this.#requestedPort < 0 ||
      this.#requestedPort > 65535
    )
      throw new Error("代理监听端口必须为0到65535的整数");
    if (options.dns !== undefined && JSON.stringify(options.dns.policy) !== JSON.stringify(policy))
      throw new Error("原代理与共享 DNS 政策不一致");
    this.#dns = options.dns ?? new NetworkDns(policy);
    this.#server = createServer(
      { maxHeaderSize: 16384 },
      (request: IncomingMessage, response: ServerResponse) => this.#forward.http(request, response),
    );
    this.#server.maxHeadersCount = 101;
    this.#server.headersTimeout = 5000;
    this.#server.requestTimeout = 30000;
    this.#server.keepAliveTimeout = 5000;
    this.#resources = new ProxyResources(this.#server);
    this.#forward = new ProxyForwarder(
      this.#dns,
      this.#resources,
      () => this.#actualPort,
      options.onEvent,
    );
    this.#server.on("connection", (socket: Socket) => this.#resources.ownClient(socket));
    this.#server.on("connect", (request: IncomingMessage, socket: Socket, head: Buffer) => {
      socket.allowHalfOpen = true;
      this.#forward.connect(request, socket, head);
    });
    this.#server.on("upgrade", (_request: IncomingMessage, socket: Socket) =>
      this.#resources.destroy(socket),
    );
    this.#server.on("clientError", (_error: Error, socket: Socket) =>
      this.#resources.destroy(socket),
    );
    this.#server.on("error", (error: Error) => {
      this.#failure ??= error;
      this.close();
    });
  }
  get policy(): NormalizedNetworkPolicy {
    return this.#policy;
  }
  get port(): number {
    return this.#resources.state === "closed" && this.#dns.pending === 0 ? 0 : this.#actualPort;
  }
  get snapshot(): ProxySnapshot {
    const resources = this.#resources;
    const closed = resources.state === "closed" && this.#dns.pending === 0;
    const state = resources.closing
      ? closed
        ? "closed"
        : resources.state !== "close_failed" && this.#failure === undefined
          ? "closing"
          : "close_failed"
      : this.#failure !== undefined
        ? "failed"
        : this.#actualPort > 0
          ? "ready"
          : this.#listening
            ? "listening"
            : "idle";
    return Object.freeze({
      state,
      port: this.port,
      clients: resources.clients,
      upstreams: resources.upstreams,
      pendingDns: this.#dns.pending,
    });
  }
  get failure(): unknown {
    const failures = [this.#failure, this.#resources.failure, this.#dns.failure].filter(
      (value) => value !== undefined,
    );
    return failures.length > 1
      ? new AggregateError(failures, "代理出口存在原失败原因")
      : failures[0];
  }
  listen(): Promise<number> {
    if (this.#resources.closing) return Promise.reject(new Error("代理已关闭；不能重开同一出口"));
    if (this.#listening) return this.#listening;
    const original = Promise.resolve().then(() => {
      if (this.#resources.closing) throw new Error("代理已关闭");
      return new Promise<number>((resolve, reject) => {
        this.#server.once("error", reject);
        this.#server.listen(this.#requestedPort, "127.0.0.1", () => {
          this.#server.removeListener("error", reject);
          const address = this.#server.address();
          if (
            this.#resources.closing ||
            !address ||
            typeof address === "string" ||
            address.port === 0
          ) {
            reject(new Error("代理监听地址不可用或已关闭"));
            return;
          }
          this.#actualPort = address.port;
          resolve(address.port);
        });
      });
    });
    this.#listening = original;
    this.#resources.listening(original);
    void original.then(undefined, (error) => {
      this.#failure ??= error;
      this.close();
    });
    return original;
  }
  envOverrides(): Record<string, string> {
    if (this.#resources.closing || this.#actualPort === 0) return {};
    const url = `http://127.0.0.1:${this.#actualPort}`;
    return {
      HTTP_PROXY: url,
      HTTPS_PROXY: url,
      ALL_PROXY: url,
      http_proxy: url,
      https_proxy: url,
      all_proxy: url,
      NO_PROXY: "",
      no_proxy: "",
    };
  }
  close(): void {
    this.#dns.close();
    this.#resources.close();
  }
  drain(): Promise<void> {
    this.close();
    if (this.#draining) return this.#draining;
    const original = Promise.allSettled([this.#resources.drain(), this.#dns.drain()]).then(
      (results) => {
        const failures = results
          .filter((result) => result.status === "rejected")
          .map((result) => result.reason as unknown);
        if (failures.length > 0) throw new AggregateError(failures, "代理原资源关闭未确认");
      },
    );
    this.#draining = original;
    const settled = (): void => {
      if (this.#draining === original) this.#draining = undefined;
    };
    void original.then(settled, (error) => {
      this.#failure ??= error;
      settled();
    });
    return original;
  }
}
