export default {
  "*.{ts,mjs}": ["eslint --fix", "prettier --write"],
  "*.{json,yaml,yml,md}": "prettier --write --ignore-unknown",
};
