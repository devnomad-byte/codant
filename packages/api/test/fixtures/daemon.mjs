import { startDaemon } from "../../dist/daemon.js";
import { createTestSwarm } from "./swarm.mjs";

try {
  const daemon = await startDaemon({ dataDirectory: process.argv[2], swarm: createTestSwarm() });
  process.send({ ready: true, instanceId: daemon.instanceId, rss: process.memoryUsage().rss });
  process.once("message", async () => {
    await daemon.close();
    process.disconnect();
  });
} catch (error) {
  process.send({ ready: false, message: error.message });
  process.disconnect();
  process.exitCode = 1;
}
