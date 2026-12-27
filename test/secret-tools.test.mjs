import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// The real server, asked over MCP, against a hub of the test. No Safari: only targets that need no tab.
test("every tool that raises the secret prompt makes the asker say which secret, what of, and what for", async () => {
  const dir = mkdtempSync("/tmp/smcp-tools-"), asked = [];
  const hub = net.createServer((s) => s.on("data", (d) => {
    asked.push(JSON.parse(String(d).trim()));
    s.write(JSON.stringify({ t: "secret", ok: true, status: "done" }) + "\n");
  }));
  await new Promise((res) => hub.listen(join(dir, "hub.sock"), res));
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL("../server.mjs", import.meta.url).pathname], env: { ...process.env, MASTER_AGENT_DIR: dir } }));
    const { tools } = await client.listTools();
    for (const name of ["secret_request", "run_with_secret", "keychain_save_login"]) {
      const { inputSchema } = tools.find((t) => t.name === name);
      for (const field of ["belongs_to", "after", ...(name === "keychain_save_login" ? [] : ["label"])]) {
        assert.ok(inputSchema.required.includes(field), name + " must require " + field);
        assert.match(inputSchema.properties[field].description, /e\.g\./, name + "." + field + " shows a concrete example");
      }
    }
    const words = { belongs_to: "Signing key of the Mac releases", after: "Signs v0.14.0 and uploads it" };
    const calls = [
      ["secret_request", { label: "Password of the release key", ...words, target: { type: "keychain", server: "example.com", account: "me" } }],
      ["run_with_secret", { label: "Password of the release key", ...words, env_name: "PW", command: "true" }],
      ["keychain_save_login", { ...words, server: "example.com", account: "me@example.com" }],
    ];
    for (const [name, args] of calls) await client.callTool({ name, arguments: args });
    assert.deepEqual(asked.map((a) => [a.note, a.belongs_to, a.after]), [
      ["Password of the release key", words.belongs_to, words.after],
      ["Password of the release key", words.belongs_to, words.after],
      ["Password for me@example.com", words.belongs_to, words.after],
    ]);
    const bare = await client.callTool({ name: "run_with_secret", arguments: { label: "Password of the release key", env_name: "PW", command: "true" } });
    assert.ok(bare.isError, "a request without the explanation is not sent");
    assert.equal(asked.length, 3);
  } finally {
    await client.close();
    hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
