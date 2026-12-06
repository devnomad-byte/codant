"use strict";
// Rendering only: the supplied PNG is embedded without changing its original bytes.
// Usage: node generate.cjs <absolute path to an existing sharp installation>
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");

async function main() {
  const modulePath = process.argv[2];
  if (!modulePath || !path.isAbsolute(modulePath))
    throw new Error(
      "Pass the absolute path to an existing sharp installation; no packages are installed.",
    );
  const sharp = require(modulePath);
  const original = await fs.readFile(path.join(__dirname, "army-ant.png"));
  const embedded = "data:image/png;base64," + original.toString("base64");
  const loadSvg = async (name) =>
    Buffer.from(
      (await fs.readFile(path.join(__dirname, name), "utf8")).replaceAll("army-ant.png", embedded),
    );
  // Uncompressed, bottom-up, 24-bit BMP works with Windows Installer's bitmap controls.
  const bmp = (pixels, width, height) => {
    const stride = (width * 3 + 3) & ~3;
    const result = Buffer.alloc(54 + stride * height);
    result.write("BM");
    result.writeUInt32LE(result.length, 2);
    result.writeUInt32LE(54, 10);
    result.writeUInt32LE(40, 14);
    result.writeInt32LE(width, 18);
    result.writeInt32LE(height, 22);
    result.writeUInt16LE(1, 26);
    result.writeUInt16LE(24, 28);
    result.writeUInt32LE(stride * height, 34);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const input = (y * width + x) * 3;
        const output = 54 + (height - 1 - y) * stride + x * 3;
        result[output] = pixels[input + 2];
        result[output + 1] = pixels[input + 1];
        result[output + 2] = pixels[input];
      }
    return result;
  };
  for (const name of ["dialog", "banner"]) {
    const svg = await loadSvg(name + ".svg");
    const { data, info } = await sharp(svg)
      .flatten({ background: "#ffffff" })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    await fs.writeFile(path.join(__dirname, name + ".bmp"), bmp(data, info.width, info.height));
    await sharp(svg)
      .png()
      .toFile(path.join(__dirname, name + ".png"));
  }
  for (const size of [64, 256])
    await sharp(await loadSvg(`icon-${size}.svg`))
      .png()
      .toFile(path.join(__dirname, `icon-${size}.png`));
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const iconSource = await loadSvg("icon-256.svg");
  const icons = await Promise.all(
    sizes.map((size) => sharp(iconSource).resize(size, size).png().toBuffer()),
  );
  const header = Buffer.alloc(6 + 16 * icons.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(icons.length, 4);
  let offset = header.length;
  for (let index = 0; index < icons.length; index++) {
    const position = 6 + index * 16;
    header[position] = sizes[index] === 256 ? 0 : sizes[index];
    header[position + 1] = header[position];
    header.writeUInt16LE(1, position + 4);
    header.writeUInt16LE(32, position + 6);
    header.writeUInt32LE(icons[index].length, position + 8);
    header.writeUInt32LE(offset, position + 12);
    offset += icons[index].length;
  }
  await fs.writeFile(path.join(__dirname, "codant.ico"), Buffer.concat([header, ...icons]));
  process.stdout.write(
    JSON.stringify({
      originalSha256: createHash("sha256").update(original).digest("hex"),
      dialog: "986x624",
      banner: "986x116",
      iconSizes: sizes,
    }) + "\n",
  );
}
main().catch((error) => {
  process.stderr.write(error.message + "\n");
  process.exitCode = 1;
});
