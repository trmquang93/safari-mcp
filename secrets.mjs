// Secrets the user types: this server never sees them. It asks the master-agent hub (hub.sock), which asks in a dialog on the Mac and
// on the paired iPhone at once, puts the value where it goes itself and does the declared step. The answer says what happened and never
// holds the value.
import net from "node:net";

export const hubSocket = () => (process.env.MASTER_AGENT_DIR || "/tmp/master-agent-" + process.getuid()) + "/hub.sock";

/** The longest a command run by the hub may take, and the slack around the phone's wait. */
const PUT_SECONDS = 600;

/**
 * One request. Resolves {ok, status: done|cancelled|timed_out|refused|busy|failed, error?, ...facts} and never rejects.
 */
export function askHub({ target, kind = "password", note = "", belongs_to = "", after = "", timeoutSeconds = 120, path = hubSocket() }) {
  return new Promise((resolve) => {
    let got = "", done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); sock.destroy(); resolve(r); } };
    const sock = net.createConnection(path, () => sock.write(JSON.stringify({ t: "secret", kind, note, belongs_to, after, timeout: timeoutSeconds, target }) + "\n"));
    const timer = setTimeout(() => finish({ ok: false, status: "failed", error: "the master-agent hub did not answer" }), (timeoutSeconds + PUT_SECONDS + 60) * 1000);
    sock.on("data", (d) => {
      got += d;
      const end = got.indexOf("\n");
      if (end < 0) return;
      try { const { t, ...r } = JSON.parse(got.slice(0, end)); finish(t === "secret" ? r : { ok: false, status: "failed", error: "unexpected answer from the hub" }); }
      catch { finish({ ok: false, status: "failed", error: "unreadable answer from the hub" }); }
    });
    sock.on("error", () => finish({ ok: false, status: "timed_out", error: "no master-agent hub is running on this Mac, and it is the hub that asks for secrets: start it (master-agent hub install)" }));
    sock.on("close", () => finish({ ok: false, status: "failed", error: "the master-agent hub closed the request: it restarted, or it is too old for secrets (master-agent update)" }));
  });
}
