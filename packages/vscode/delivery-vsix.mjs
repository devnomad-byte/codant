/** Minimal bounded ZIP STORE for an installable local VSIX; no filesystem or package-manager capabilities. */
const MAX_BYTES = 64 * 1024 * 1024;
const crcTable = new Uint32Array(256);
for (let value = 0; value < 256; value += 1) {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  crcTable[value] = crc >>> 0;
}
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
export function assertDeliveryPath(name) {
  if (
    typeof name !== "string" ||
    !name ||
    name.length > 256 ||
    !/^[A-Za-z0-9@._/-]+$/u.test(name) ||
    name.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("Delivery path must be a bounded safe relative file name");
}
function zipStore(entries) {
  if (!entries.length || entries.length > 512)
    throw new Error("VSIX entry count exceeds fixed budget");
  const local = [],
    central = [],
    names = new Set();
  let offset = 0,
    contentBytes = 0;
  for (const entry of entries) {
    if (!(entry.fixedContentTypes === true && entry.path === "[Content_Types].xml"))
      assertDeliveryPath(entry.path);
    const key = entry.path.toLowerCase();
    if (names.has(key)) throw new Error("VSIX duplicate/ambiguous file name");
    names.add(key);
    if (!Buffer.isBuffer(entry.bytes)) throw new Error("VSIX entry must be captured bytes");
    const name = Buffer.from(entry.path, "utf8"),
      bytes = entry.bytes;
    contentBytes += bytes.length;
    if (contentBytes > MAX_BYTES || name.length > 512 || bytes.length > MAX_BYTES)
      throw new Error("VSIX byte budget exceeded");
    const checksum = crc32(bytes),
      header = Buffer.alloc(30),
      directory = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(10273, 12);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(0x0314, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x0800, 8);
    directory.writeUInt16LE(0, 10);
    directory.writeUInt16LE(0, 12);
    directory.writeUInt16LE(10273, 14);
    directory.writeUInt32LE(checksum, 16);
    directory.writeUInt32LE(bytes.length, 20);
    directory.writeUInt32LE(bytes.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE((0x81a4 * 65536) >>> 0, 38);
    directory.writeUInt32LE(offset, 42);
    local.push(header, name, bytes);
    central.push(directory, name);
    offset += header.length + name.length + bytes.length;
  }
  const centralBytes = central.reduce((sum, value) => sum + value.length, 0),
    end = Buffer.alloc(22);
  if (offset + centralBytes + end.length > MAX_BYTES)
    throw new Error("Encoded VSIX exceeds byte budget");
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end], offset + centralBytes + end.length);
}
const xml = (value) => {
  const text = String(value);
  for (const character of text) {
    const point = character.codePointAt(0);
    if (
      (point < 32 && ![9, 10, 13].includes(point)) ||
      (point >= 0xd800 && point <= 0xdfff) ||
      point === 0xfffe ||
      point === 0xffff
    )
      throw new Error("VSIX metadata contains invalid XML characters");
  }
  return text.replace(
    /[<>&"']/gu,
    (character) =>
      ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[character],
  );
};
/** Official VSIX2.0 fields match installed vscode-vsce 3.9.2 toVsixManifest; its unlink writer is not called. */
export function createLocalVsix(files, manifest, target) {
  if (
    manifest.name !== "codant-vscode" ||
    manifest.version !== "0.1.0" ||
    manifest.engines?.vscode !== "^1.113.0" ||
    manifest.extensionKind?.join(",") !== "workspace" ||
    typeof manifest.publisher !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(manifest.publisher)
  )
    throw new Error("VSIX metadata does not match validated extension manifest");
  if (!/^(win32|darwin|linux|alpine)-(x64|arm64)$/u.test(target))
    throw new Error("Invalid declared VSIX target");
  const names = new Set(files.map((file) => file.path));
  for (const required of [
    "package.json",
    "README.md",
    "LICENSE",
    "resources/ant.svg",
    "dist/extension.js",
    "dist/webview.js",
    "dist/sqlite-outbox-worker.js",
  ])
    if (!names.has(required)) throw new Error("Missing required VSIX content: " + required);
  const properties = {
    "Microsoft.VisualStudio.Code.Engine": manifest.engines.vscode,
    "Microsoft.VisualStudio.Code.ExtensionDependencies": "",
    "Microsoft.VisualStudio.Code.ExtensionPack": "",
    "Microsoft.VisualStudio.Code.ExtensionKind": "workspace",
    "Microsoft.VisualStudio.Code.LocalizedLanguages": "",
    "Microsoft.VisualStudio.Code.EnabledApiProposals": "",
    "Microsoft.VisualStudio.Code.ExecutesCode": "true",
    "Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown": "true",
    "Microsoft.VisualStudio.Services.Content.Pricing": "Free",
  };
  const propertyXml = Object.entries(properties)
    .map(([id, value]) => '<Property Id="' + xml(id) + '" Value="' + xml(value) + '" />')
    .join("");
  const vsix =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">' +
    '<Metadata><Identity Language="en-US" Id="' +
    xml(manifest.name) +
    '" Version="' +
    xml(manifest.version) +
    '" Publisher="' +
    xml(manifest.publisher) +
    '" TargetPlatform="' +
    xml(target) +
    '" />' +
    "<DisplayName>" +
    xml(manifest.displayName ?? manifest.name) +
    '</DisplayName><Description xml:space="preserve">' +
    xml(manifest.description ?? "") +
    "</Description><Tags/><Categories>" +
    xml((manifest.categories ?? []).join(",")) +
    "</Categories><GalleryFlags/>" +
    "<Properties>" +
    propertyXml +
    "</Properties><License>extension/LICENSE</License></Metadata>" +
    '<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/><Assets>' +
    '<Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>' +
    '<Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>' +
    '<Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true"/>' +
    "</Assets></PackageManifest>";
  const types =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    [
      ["json", "application/json"],
      ["vsixmanifest", "text/xml"],
      ["js", "application/javascript"],
      ["cjs", "application/javascript"],
      ["mjs", "application/javascript"],
      ["svg", "image/svg+xml"],
      ["node", "application/octet-stream"],
      ["txt", "text/plain"],
      ["md", "text/markdown"],
    ]
      .map(([ext, content]) => '<Default Extension="' + ext + '" ContentType="' + content + '"/>')
      .join("") +
    '<Override PartName="/extension/LICENSE" ContentType="text/plain"/></Types>';
  return zipStore([
    { path: "extension.vsixmanifest", bytes: Buffer.from(vsix) },
    // OPC specifies brackets; this one fixed metadata name is not an application-controlled path.
    { path: "[Content_Types].xml", bytes: Buffer.from(types), fixedContentTypes: true },
    ...files.map((file) => ({ path: "extension/" + file.path, bytes: file.bytes })),
  ]);
}
