import { adapterForWire } from "../src/model/client.js";
import type { ModelCapacityReference } from "../src/model/client.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import type { BoundModel, WireAdapter, WireType } from "../src/model/types.js";

/** Each adapter fixture has one real in-memory owner; no state file, credentials or cleanup. */
export function fixtureCapacity(): (bound: BoundModel) => ModelCapacityReference {
  const owner = new ModelCapacityOwner();
  const references = new WeakMap<BoundModel, ModelCapacityReference>();
  const providers: Record<string, { base_url: string }> = Object.create(null) as Record<
    string,
    { base_url: string }
  >;
  const models: Record<string, { provider: string }> = Object.create(null) as Record<
    string,
    { provider: string }
  >;
  let revision = 0;
  return (bound) => {
    const previous = references.get(bound);
    if (previous !== undefined) return previous;
    providers[bound.provider] = { base_url: bound.baseUrl };
    models[bound.alias] = { provider: bound.provider };
    owner.apply(++revision, resolveCapacityConfig(undefined, providers, models));
    const reference = Object.freeze({
      owner,
      binding: owner.bind({ kind: "model", name: bound.alias }),
      configRevision: revision,
      context: Object.freeze({ purpose: "conversation" as const }),
    });
    references.set(bound, reference);
    return reference;
  };
}

export function capacityAdapter(wire: WireType, fetchImpl?: typeof globalThis.fetch): WireAdapter {
  return adapterForWire(wire, fetchImpl, fixtureCapacity());
}
