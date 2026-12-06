/** Tool-only HTTP(S) GET: the original policy selects one numeric address exactly once. */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, isIP } from "node:net";
import { connect as tlsConnect, checkServerIdentity } from "node:tls";
import { normalizeNetworkHost, type NormalizedNetworkPolicy } from "./network-policy.js";
import { NetworkDnsFailure, type NetworkDns } from "./network-dns.js";
import { NetworkGetResources, NetworkGetCloseFailure } from "./network-get-resources.js";
import { networkGetBody } from "./network-get-body.js";
import type { ProxyEvent } from "./network-proxy.js";

export interface NetworkGetOptions {
  readonly signal?: AbortSignal;
  readonly assertCurrent: () => void;
  /** Check authority only before a new DNS lookup, connection or HTTP dispatch. */
  readonly beforeDispatch?: () => void;
}
export interface NetworkGetResponse {
  readonly response: Response;
  readonly confirmClose: (originalCancellation?: Promise<void>) => Promise<void>;
}
export class NetworkGet {
  readonly #resources = new NetworkGetResources();
  constructor(
    readonly policy: NormalizedNetworkPolicy,
    readonly dns: NetworkDns,
    readonly authorize: () => void,
    readonly proxyPort: () => number = () => 0,
    readonly onEvent?: (event: ProxyEvent) => void,
  ) {
    if (JSON.stringify(policy) !== JSON.stringify(dns.policy))
      throw new Error("工具 GET 与原 DNS 政策不一致");
    Object.freeze(this);
  }
  get active(): number {
    return this.#resources.active;
  }
  get unconfirmedResources(): boolean {
    return this.#resources.unconfirmedResources;
  }
  get failure(): unknown {
    return this.#resources.failure;
  }
  close(): void {
    this.#resources.close();
  }
  drain(): Promise<void> {
    return this.#resources.drain();
  }

  async open(value: string, options: NetworkGetOptions): Promise<NetworkGetResponse> {
    this.authorize();
    options.assertCurrent();
    options.signal?.throwIfAborted();
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new NetworkDnsFailure("invalid_target");
    const host = normalizeNetworkHost(url.hostname),
      secure = url.protocol === "https:";
    const port = Number(url.port || (secure ? 443 : 80));
    if (this.policy.mode === "off") {
      this.onEvent?.({ host, port, decision: "deny", reason: "off" });
      throw new NetworkDnsFailure("off");
    }
    let allowed = false;
    const entry = this.#resources.begin();
    let headerTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectAborted: (cause: unknown) => void = () => undefined;
    const aborted = new Promise<never>((_, reject) => {
      rejectAborted = reject;
    });
    const abort = (): void => {
      const cause: unknown = options.signal?.reason ?? new Error("GET 已取消");
      entry.note(cause);
      entry.stop();
      rejectAborted(cause);
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    void entry.closed.then(() => options.signal?.removeEventListener("abort", abort));
    const assertCurrent = (): void => {
      options.signal?.throwIfAborted();
      entry.assertOpen();
      this.authorize();
      options.assertCurrent();
    };
    const assertDispatch = (): void => {
      assertCurrent();
      options.beforeDispatch?.();
    };
    try {
      assertDispatch();
      const destination = await Promise.race([
        this.dns.resolve(
          host,
          port,
          this.proxyPort(),
          (original) => entry.ownLookup(original),
          assertDispatch,
        ),
        aborted,
      ]);
      assertDispatch();
      allowed = true;
      this.onEvent?.({ host, port, decision: "allow", reason: "allowed" });
      const received = new Promise<Response>((resolve, reject) => {
        headerTimer = setTimeout(() => {
          const cause = new NetworkDnsFailure("upstream_unavailable");
          entry.note(cause);
          entry.stop();
          reject(cause);
        }, 5000);
        headerTimer.unref();
        const createConnection = (): ReturnType<typeof netConnect> => {
          assertDispatch();
          const address = { host: destination.address, family: destination.family, port };
          return entry.ownSocket(
            secure
              ? tlsConnect({
                  ...address,
                  ...(isIP(host) === 0 ? { servername: host } : {}),
                  rejectUnauthorized: true,
                  checkServerIdentity: (name, cert) => {
                    void name;
                    return checkServerIdentity(host, cert);
                  },
                })
              : netConnect(address),
          );
        };
        const original = (secure ? httpsRequest : httpRequest)({
          hostname: destination.address,
          family: destination.family,
          port,
          method: "GET",
          path: url.pathname + url.search,
          createConnection,
          maxHeaderSize: 16384,
          headers: {
            host: url.host,
            connection: "close",
            "user-agent": "codant-worker/0.0.1",
            "accept-encoding": secure ? "gzip, deflate, br" : "gzip, deflate",
          },
        });
        entry.ownRequest(original);
        original.maxHeadersCount = 101;
        original.once("error", reject);
        original.once("close", () => reject(new Error("GET 在响应前关闭")));
        original.once("upgrade", (message) => {
          try {
            entry.ownResponse(message);
          } catch (cause) {
            entry.note(cause);
          }
          entry.stop();
          reject(new Error("GET 不支持协议升级"));
        });
        original.once("response", (message) => {
          try {
            entry.ownResponse(message);
            assertCurrent();
            if (message.rawHeaders.length / 2 > 100) throw new NetworkDnsFailure("header_count");
            const headers = new Headers();
            for (let at = 0; at < message.rawHeaders.length; at += 2)
              headers.append(message.rawHeaders[at] ?? "", message.rawHeaders[at + 1] ?? "");
            const status = message.statusCode ?? 0;
            const noBody = [204, 205, 304].includes(status);
            const body = noBody ? null : networkGetBody(message, entry);
            if (noBody) message.resume();
            resolve(
              new Response(body, {
                status,
                statusText: message.statusMessage ?? "",
                headers,
              }),
            );
          } catch (cause) {
            entry.note(cause);
            entry.stop();
            reject(cause);
          }
        });
        assertDispatch();
        original.end();
      });
      const response = await Promise.race([received, aborted]);
      assertCurrent();
      return { response, confirmClose: entry.confirmClose };
    } catch (cause) {
      entry.note(cause);
      entry.stop();
      entry.finishOpening();
      if (!allowed && cause instanceof NetworkDnsFailure) {
        try {
          this.onEvent?.({ host, port, decision: "deny", reason: cause.reason });
        } catch (observer) {
          entry.note(observer);
        }
      }
      try {
        await entry.confirmClose();
      } catch (close) {
        throw new NetworkGetCloseFailure(
          new AggregateError([cause, close], "工具 GET 失败且原资源未确认", { cause }),
          entry.confirmClose,
        );
      }
      throw cause;
    } finally {
      if (headerTimer !== undefined) clearTimeout(headerTimer);
      entry.finishOpening();
    }
  }
}
