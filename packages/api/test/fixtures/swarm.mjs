import { FakeClock, MockRuntime, PheromoneBus } from "@codant/core/bus";
import { ModelClient } from "@codant/core/model";

export function createTestSwarm() {
  const clock = new FakeClock();
  const bus = new PheromoneBus(clock);
  const modelClient = new ModelClient();
  modelClient.list = async () => {
    throw new Error("Offline fixture forbids model list/config reads");
  };
  modelClient.bind = async () => {
    throw new Error("Offline fixture forbids model binding/network");
  };
  const runtime = new MockRuntime({ bus, clock });
  // Offline interface substitute, not the product's real task executor.
  const taskExecutor = {
    async submit(input) {
      const taskId = runtime.submit({
        title: input.title,
        ...(input.acceptance !== undefined ? { acceptance: input.acceptance } : {}),
      });
      return { taskId, rootTaskId: taskId };
    },
  };
  return { bus, runtime, modelClient, taskExecutor };
}
