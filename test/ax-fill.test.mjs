// The real helper (vscreen ax) filling fields of an off-screen WebKit view: no Safari, nothing shown, no focus taken. A password must
// reach the page as an input event with no key pressed, which is what makes the fill work whatever app is in front, Safari included.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { helper, screenLocked } from "../agent-window.mjs";

const here = dirname(fileURLToPath(import.meta.url));
// starts in lower case and has a space, a quote and a non-ASCII letter: it must arrive exactly so
const SECRET = "pa ss-Wörd'1";

const skip = process.platform !== "darwin" ? "macOS only" : (await screenLocked()) ? "the screen is locked" : false;

function lines(child) {
  const queue = [], waiting = [];
  createInterface({ input: child.stdout }).on("line", (l) => (waiting.length ? waiting.shift()(l) : queue.push(l)));
  return () => new Promise((resolve, reject) => {
    if (queue.length) return resolve(queue.shift());
    const timer = setTimeout(() => reject(new Error("no answer from the helper or the host")), 20000);
    waiting.push((l) => { clearTimeout(timer); resolve(l); });
  });
}

test("vscreen ax fills password and text fields, and the page learns of it without a key", { skip, timeout: 180000 }, async (t) => {
  const bin = await helper(); // throws without the Command Line Tools
  const dir = mkdtempSync(join(tmpdir(), "smcp-ax-"));
  let host, ax;
  try {
    execFileSync("clang", ["-fobjc-arc", "-framework", "AppKit", "-framework", "WebKit", join(here, "ax-host.m"), "-o", join(dir, "host")]);
    host = spawn(join(dir, "host"), [join(here, "ax-fill.html")], { stdio: ["pipe", "pipe", "inherit"] });
    const said = lines(host), events = [];
    const wid = (await said()).split(" ")[1];
    while ((await said()) !== "ready");
    // WebKit builds its accessibility tree when first asked: a first listing can come back empty
    let first, answer;
    for (let i = 0; i < 40; i++) {
      ax = spawn(bin, ["ax", String(host.pid), wid], { stdio: ["pipe", "pipe", "pipe"] });
      let err = "";
      ax.stderr.on("data", (d) => (err += d));
      answer = lines(ax);
      try { first = JSON.parse(await answer()); } catch (e) {
        if (/Accessibility permission/.test(err)) return t.skip("no Accessibility permission for the app running the tests");
        throw new Error(err || e.message);
      }
      if (first.elements.some((e) => e.label.includes("Frame password"))) break;
      ax.kill();
      await new Promise((r) => setTimeout(r, 250));
    }
    // the host posts page events on its own time
    const pump = (async () => { for (;;) events.push(JSON.parse(await said())); })().catch(() => {});

    for (const [label, value] of [["Page password", SECRET], ["Used password", SECRET], ["Shadow password", SECRET], ["Frame password", SECRET], ["Email", "made-up@example.invalid"]]) {
      await t.test(label, async () => {
        const row = first.elements.find((e) => e.role === "AXTextField" && e.label.includes(label));
        assert.ok(row, "field not listed: " + JSON.stringify(first.elements));
        events.length = 0;
        ax.stdin.write(JSON.stringify({ op: "fill", i: row.i, frames: row.frames, value }) + "\n");
        assert.deepEqual(JSON.parse(await answer()), { ok: true });
        await new Promise((r) => setTimeout(r, 300));
        const mine = events.filter((e) => e.field === label);
        assert.deepEqual(mine.filter((e) => e.type.startsWith("key")), [], "a key reached the page");
        const last = mine.filter((e) => e.type === "input").at(-1);
        assert.ok(last, "the page got no input event: " + JSON.stringify(mine));
        assert.deepEqual([last.inputType, last.value], ["insertText", value]);
      });
    }
    ax.stdin.end();
    host.stdin.end();
    await pump;
  } finally {
    ax?.kill();
    host?.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
