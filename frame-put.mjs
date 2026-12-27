// Run by the master-agent hub (askHere in server.mjs): the hub puts what the user typed in FRAME_SECRET, and this hands it to the
// waiting safari-mcp server over that server's private socket. Nothing is printed; the exit code says whether it arrived.
import net from "node:net";

const [path] = process.argv.slice(2);
const value = process.env.FRAME_SECRET;
if (!path || !value) process.exit(2);
const sock = net.createConnection(path, () => sock.write(JSON.stringify({ value }) + "\n"));
let got = "";
sock.on("data", (d) => (got += d));
sock.on("error", () => process.exit(3));
sock.on("close", () => process.exit(got === "ok\n" ? 0 : 1));
