// Canonical UTF8/LF pins; ROOT receipts separately preserve actual raw bytes.
export const patchSourcePins = Object.freeze({
  "packages/core/src/ant/patch-format.ts":
    "25e0b36116430d8d4c1f4751eff628645d398ae8063fde5c8bc16bd85382d929",
  "packages/core/src/ant/patch-seek.ts":
    "f3852fadbffd5f89a0dbb6699d528c724d0b1fcea58dd3d7936dfa4f3730fde3",
  "packages/core/src/ant/patch-plan.ts":
    "83cb74da5121481c0f8ae3fb07e9b016617d2b02d3542cde20038845aec181b7",
  "packages/core/src/ant/patch-commit.ts":
    "bd74e1af5032c83402df9cf0ebec2138efd453ec4d2b209c462eb12034556db5",
  "packages/core/src/ant/file-version.ts":
    "053a457808fbacf3e86c656abe5a205e148508f10995c1cff4a390c0fe27d0c4",
  "packages/core/src/ant/edit-tools.ts":
    "c83f428ed83fac5a83089bdbd5bf3f3216cd0188c6424d576c36f547df387322",
  "packages/core/src/ant/write-domain.ts":
    "ed6d62dc80b5e520af23c096a868dfca6f0fd0d76bbfb2951dc09d488b85de5a",
  "packages/core/src/platform.ts":
    "6170dbb1007d727c28397c6a92d5fa8c4cf3a7d25de9c91c8cf780cc8e381cd3",
  "packages/core/src/bus/command-draft.ts":
    "8c09bdb3b916fb0c996207cdb510d75764a15231ca4339c078736f92447ba2c1",
});
export const patchFixturePins = Object.freeze({
  "scripts/test/fixtures/patch-runtime-loader.mjs":
    "ba56d287cfa077c6cc127e5a055badd69350e42968d643804d0c067b1e7c5835",
  "scripts/test/fixtures/patch-runtime-ports.mjs":
    "ec7ad83fabba40cbd82ae3a1a55300a0a94f092a61abaca731a9a0ce1e60357c",
  "scripts/test/fixtures/patch-runtime-files.mjs":
    "5b4c2b39e57d777ded0d75205a5298480553b4f893414e21bc2829b8ef27358d",
  "scripts/test/fixtures/patch-runtime-native.mjs":
    "cc42f20243aea1b5f6297128953c399771595291b6cd1caff55e9b713f33b34d",
});
