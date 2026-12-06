// Explicit unrelated actuators. A missing import still fails in the original loader.
export function installCurrentSkillPorts({ replace, deny, RealmError }) {
  const no = () => deny("unselected post-DDD22 actuator");
  const core = (name, values) => replace(`packages/core/src/${name}.ts`, values);
  core("ant/git-read", { GitReadError: class extends RealmError {} });
  for (const [name, names] of [
    ["ant/write-domain", ["captureWriteRoot", "captureWritableTargets", "resolveWriteTargets"]],
    ["ant/image-session", ["persistImage", "loadImage", "persistedText"]],
    ["ant/compact-session", ["runCompact", "summaryAsMessage"]],
    ["ant/worker-hook-execution", ["executeWorkerHook"]],
    ["ant/web-fetch", ["webFetchTarget"]],
    ["ant/web-fetch-action", ["executeWebFetchAction"]],
    ["ant/skill-package-action", ["executeSkillPackageAction", "preflightSkillPackageAction"]],
  ])
    core(name, Object.fromEntries(names.map((key) => [key, no])));
}
