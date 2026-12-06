/** 内联 MCP 假服务器（DDD23 测试）：读行 JSON-RPC，回 initialize/tools/list/tools/call。 */
const lines = [];
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  lines.push(chunk);
  const all = lines.join("").split("\n");
  const rest = all.pop();
  lines.length = 0;
  if (rest !== undefined && rest.length > 0) lines.push(rest);
  for (const line of all) {
    if (line.trim().length === 0) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.method === "initialize") {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "fake", version: "1.0" },
          },
        }) + "\n",
      );
    } else if (msg.method === "tools/list") {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              {
                name: "echo",
                description: "回声",
                inputSchema: { type: "object", properties: { text: { type: "string" } } },
              },
            ],
          },
        }) + "\n",
      );
    } else if (msg.method === "tools/call") {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "called:" + msg.params.name }] },
        }) + "\n",
      );
    }
  }
});
