import { startDaemon as startOfflineDaemon } from "../../dist/daemon.js?offline-original";

export async function startDaemon(options) {
  if (typeof options !== "object" || options?.swarm === undefined) {
    throw new Error("Offline fixture forbids the default daemon runtime");
  }
  return startOfflineDaemon(options);
}

export function startStdioDaemon() {
  throw new Error("Offline fixture forbids the retired standalone stdio runtime");
}
