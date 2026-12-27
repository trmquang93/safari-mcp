import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { askHub } from "../secrets.mjs";

/** A hub of the test on a socket of its own: answers each request with reply(request), or closes without a word when it returns null. */
async function hub(reply) {
  const dir = mkdtempSync("/tmp/smcp-hub-"), path = join(dir, "hub.sock"), asked = [];
  const server = net.createServer((s) => {
    s.on("data", (d) => {
      const q = JSON.parse(String(d).trim()); asked.push(q);
      const r = reply(q);
      if (r === null) return s.end();
      s.write(JSON.stringify(r) + "\n");
    });
  });
  await new Promise((res) => server.listen(path, res));
  return { path, asked, close: () => { server.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("askHub: sends the destination to the hub and hands back what happened", async () => {
  const h = await hub(() => ({ t: "secret", ok: true, status: "done", host: "example.com", submitted: false }));
  const target = { type: "page", window: 3, tab: 1, selector: "#p" };
  const r = await askHub({ target, kind: "otp", note: "the code", belongs_to: "my shop account", after: "signs in", timeoutSeconds: 30, path: h.path });
  assert.deepEqual(r, { ok: true, status: "done", host: "example.com", submitted: false });
  assert.deepEqual(h.asked, [{ t: "secret", kind: "otp", note: "the code", belongs_to: "my shop account", after: "signs in", timeout: 30, target }]);
  h.close();
});

test("askHub: no hub is timed_out, a hub that drops the request is failed", async () => {
  const none = await askHub({ target: {}, path: "/tmp/smcp-no-such-hub.sock" });
  assert.equal(none.status, "timed_out");
  const old = await hub(() => null);
  const r = await askHub({ target: {}, path: old.path });
  assert.deepEqual([r.ok, r.status], [false, "failed"]);
  assert.match(r.error, /update/);
  old.close();
});
