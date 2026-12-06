// DDD22: exact inactive Skills boundary for unrelated lifecycle/presentation tests.
// Always call the original failure registry before rejecting, even if UI catches it.
const portsByDeny = new WeakMap();
export function createUnsupportedSkillsPorts(deny) {
  if (typeof deny !== "function") throw new TypeError("Skills fixture requires its original deny");
  const previous = portsByDeny.get(deny);
  if (previous !== undefined) return previous;
  const refuse = async (method) => {
    deny("unsupported Skills fixture method " + method);
    throw new Error("Skills fixture deny unexpectedly returned");
  };
  const ports = Object.freeze({
    skills: Object.freeze({
      owner: Object.freeze({}),
      isCurrent: () => false,
      catalog: () => refuse("catalog"),
      set: () => refuse("set"),
    }),
    submitSkill: () => refuse("submitSkill"),
    resetSkills: () => {},
  });
  portsByDeny.set(deny, ports);
  return ports;
}
