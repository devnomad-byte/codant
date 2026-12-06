const BRAND_COLOR = "#0F766E";

export function resolveAccent(stdout: NodeJS.WriteStream = process.stdout): string | undefined {
  const noColor = (process.env.NO_COLOR ?? "") !== "";
  const depth = typeof stdout.getColorDepth === "function" ? stdout.getColorDepth() : 1;
  if (noColor || depth < 24) return undefined;
  return BRAND_COLOR;
}
