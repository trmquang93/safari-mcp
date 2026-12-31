import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// The real server, asked over MCP. Asking the user for a secret is master-agent's job: this server only fills saved logins.
test("no tool asks the user for a secret; the instructions send the agent to master-agent", async () => {
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL("../server.mjs", import.meta.url).pathname] }));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const gone of ["secret_request", "run_with_secret", "keychain_save_login"]) assert.ok(!names.includes(gone), gone + " is still registered");
    for (const kept of ["keychain_list_logins", "keychain_fill_login"]) assert.ok(names.includes(kept), kept + " is missing");
    assert.match(client.getInstructions(), /keychain_fill_login.*master-agent's secret_request or run_with_secret/);
  } finally {
    await client.close();
  }
});
