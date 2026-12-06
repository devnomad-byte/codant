process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  process.stdout.write("pong:" + c.trim() + "\n");
});
