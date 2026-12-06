import { configureModelVision, readModelVision } from "@codant/api/model";

/** This command changes a user declaration, never infers or probes model support. */
export async function runModelCapabilitiesCommand(rest: readonly string[]): Promise<number> {
  const alias = rest[0];
  if (
    alias === undefined ||
    alias.length === 0 ||
    alias.startsWith("--") ||
    /[\u0000-\u001f\u007f]/u.test(alias) ||
    (rest.length !== 1 &&
      !(rest.length === 3 && rest[1] === "--vision" && (rest[2] === "on" || rest[2] === "off")))
  ) {
    process.stderr.write("用法: codant model capabilities <别名> [--vision on|off]\n");
    return 1;
  }
  let vision: boolean;
  if (rest.length === 1) vision = (await readModelVision(alias)).vision;
  else {
    vision = rest[2] === "on";
    await configureModelVision(alias, vision);
  }
  process.stdout.write(`模型 ${alias}：图片${vision ? "已声明" : "未声明"}（vision）；未实测。\n`);
  return 0;
}
