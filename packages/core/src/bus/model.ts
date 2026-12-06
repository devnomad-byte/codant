/** 模型接缝（DDD 04 §6.1）：MockRuntime 消费决策；DDD 05 换真模型实现不动运行时骨架。 */
export const MOCK_SCENARIOS = ["simple", "fork", "race", "stale", "alarm", "cap"] as const;

export type MockScenarioId = (typeof MOCK_SCENARIOS)[number];

export type MockAction =
  | { kind: "trail" }
  | { kind: "decompose"; count: number }
  | { kind: "alarm" }
  | { kind: "resolve" }
  | { kind: "overdeposit"; amount: number }
  | { kind: "stall" }
  | { kind: "wait" }
  | { kind: "complete" };

export interface ModelTurnInput {
  scenario: MockScenarioId;
  role: "root" | "child";
  turn: number;
}

export interface ModelAdapter {
  decide(input: ModelTurnInput): Promise<MockAction>;
}

/** 确定性脚本（六场景 M1–M6，DDD 04 §6.4）：turn 驱动，无随机、无真实模型调用。 */
const SCRIPTS: Readonly<
  Record<MockScenarioId, (role: "root" | "child", turn: number) => MockAction>
> = {
  simple: (_role, turn) => (turn < 4 ? { kind: "trail" } : { kind: "complete" }),
  race: (_role, turn) => (turn < 4 ? { kind: "trail" } : { kind: "complete" }),
  fork: (role, turn) =>
    role === "child"
      ? turn < 4
        ? { kind: "trail" }
        : { kind: "complete" }
      : turn === 1
        ? { kind: "decompose", count: 2 }
        : turn === 2
          ? { kind: "wait" }
          : { kind: "complete" },
  stale: (_role, turn) =>
    turn === 1
      ? { kind: "trail" }
      : turn <= 3
        ? { kind: "stall" }
        : turn === 4
          ? { kind: "trail" }
          : { kind: "complete" },
  alarm: (role, turn) =>
    role === "child"
      ? turn === 1
        ? { kind: "alarm" }
        : turn === 2
          ? { kind: "resolve" }
          : { kind: "complete" }
      : turn === 1
        ? { kind: "decompose", count: 2 }
        : turn === 2
          ? { kind: "wait" }
          : { kind: "complete" },
  cap: (_role, turn) =>
    turn === 1
      ? { kind: "overdeposit", amount: 15 }
      : turn === 2
        ? { kind: "trail" }
        : { kind: "complete" },
};

export class MockModelAdapter implements ModelAdapter {
  decide(input: ModelTurnInput): Promise<MockAction> {
    return Promise.resolve(SCRIPTS[input.scenario](input.role, input.turn));
  }
}
