// Test helpers: a throwaway keychain file (the user's keychains are never touched) and a ps sampler that looks for secrets in process argv.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { runSecurity } from "../keychain.mjs";

const searchList = async () => [...(await runSecurity(["list-keychains", "-d", "user"])).stdout.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

/** Creates an unlocked, empty keychain in a temp dir. create-keychain adds it to the user's search list, so the list is put back at once and verified again on cleanup. */
export async function throwawayKeychain() {
  if (process.env.SAFARI_MCP_REAL_KEYCHAIN !== "1") throw new Error("the real /usr/bin/security can put a question on the screen: set SAFARI_MCP_REAL_KEYCHAIN=1 to run it");
  const dir = mkdtempSync(join(tmpdir(), "smcp-kc-"));
  const path = join(dir, "throwaway.keychain-db");
  const before = await searchList();
  const restore = async () => { if ((await searchList()).join("\n") !== before.join("\n")) await runSecurity(["list-keychains", "-d", "user", "-s", ...before]); };
  try {
    for (const args of [["create-keychain", "-p", "", path], ["set-keychain-settings", path], ["unlock-keychain", "-p", "", path]]) {
      const r = await runSecurity(args);
      if (r.code !== 0) throw new Error("keychain setup failed: " + args[0] + " " + r.stderr);
    }
  } finally { await restore(); }
  return {
    path, dir,
    async cleanup() {
      await runSecurity(["delete-keychain", path]);
      await restore();
      rmSync(dir, { recursive: true, force: true });
      const after = await searchList();
      if (after.join("\n") !== before.join("\n")) throw new Error("keychain search list was not restored: " + after.join(","));
    },
  };
}

/** Samples every process's full command line while running; hits lists the needles that ever appeared. */
export function psSampler(needles, everyMs = 25) {
  let hits = new Set(), samples = 0, busy = false;
  const timer = setInterval(() => {
    if (busy) return; busy = true;
    execFile("/bin/ps", ["-axo", "command="], { maxBuffer: 64e6 }, (e, out) => { busy = false; if (e) return; samples++; for (const n of needles) if (out.includes(n)) hits.add(n); });
  }, everyMs);
  return { stop() { clearInterval(timer); return { samples, hits: [...hits] }; } };
}
