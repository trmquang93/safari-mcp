// The frame fixtures served on the loopback: any *.localhost name reaches it, so pages of the same site (a.site.localhost,
// b.site.localhost) and of another one (c.other.localhost) can frame each other. No outside network.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const handler = (req, res) => {
  const name = req.url.split("?")[0].slice(1);
  if (!/^frame-(top|login)\.html$/.test(name)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(readFileSync(join(here, name)));
};
const listen = (server, port, host) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });

/** {url(host, path), top(frameUrl, host), close} */
export async function frameFixture() {
  const v4 = createServer(handler), v6 = createServer(handler);
  await listen(v4, 0, "127.0.0.1");
  const port = v4.address().port;
  await listen(v6, port, "::1").catch(() => {});
  const url = (host, path) => `http://${host}:${port}/${path}`;
  return {
    url,
    top: (frameUrl, host = "www.site.localhost") => url(host, "frame-top.html?frame=" + encodeURIComponent(frameUrl)),
    close: () => { for (const s of [v4, v6]) { s.closeAllConnections(); s.close(); } },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const f = await frameFixture();
  console.log(f.top(f.url("login.site.localhost", "frame-login.html")));
}
