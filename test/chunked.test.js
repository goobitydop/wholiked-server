const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wholiked-"));
Object.assign(process.env, { STATE_DIRECTORY: dir, TT_COOKIE: "test", SLOTS: "128", FFMPEG: path.join(dir, "absent") });
require("axios").defaults.proxy = false;
const { server, convReady, take, vcache, failedAt } = require("../server");

async function listen(s) {
  await once(s.listen(0, "127.0.0.1"), "listening");
  return "http://127.0.0.1:" + s.address().port;
}
function close(s) { s.close(); s.closeAllConnections(); }
let base, id = 30000;
test.before(async () => { await convReady; base = await listen(server); });
test.after(() => { close(server); fs.rmSync(dir, { recursive: true, force: true }); });

async function source(t, serve) {
  let hits = 0;
  const origin = http.createServer((req, res) => serve(res, ++hits, req));
  const play = await listen(origin);
  t.after(() => close(origin));
  const video = { id: String(++id), play: play + "/" + id };
  const slot = take(video), route = "/v/" + slot;
  const get = (range) => fetch(base + route, { headers: range ? { range } : {}, signal: AbortSignal.timeout(6000) });
  return { slot, route, get, id: video.id, hits: () => hits };
}

const chunked = { "content-type": "video/mp4", "transfer-encoding": "chunked" };

test("sans taille, 12 lecteurs partagent la même source, y compris en Range", async (t) => {
  let release, clients = 0;
  const gate = new Promise((r) => { release = r; });
  const v = await source(t, async (res, n) => {
    if (n > 1) { res.writeHead(503); return res.end(); }
    res.writeHead(200, chunked);
    res.write("abc");
    await gate;
    res.end("def");
  });
  const count = (req) => { if (req.url === v.route && ++clients === 12) release(); };
  server.on("request", count);
  t.after(() => { server.off("request", count); release(); });
  const cases = [[null, 200, null, "abcdef"], ["bytes=1-3", 206, "bytes 1-3/6", "bcd"], ["bytes=-2", 206, "bytes 4-5/6", "ef"]];
  await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const [range, status, span, body] = cases[i % cases.length];
    const r = await v.get(range);
    assert.equal(r.status, status);
    assert.equal(r.headers.get("content-range"), span);
    assert.equal(r.headers.get("content-length"), String(body.length));
    assert.equal(await r.text(), body);
  }));
  assert.equal((await v.get("bytes=6-")).status, 416);
  assert.equal(await (await v.get()).text(), "abcdef");
  assert.equal(v.hits(), 1);
  assert.equal(failedAt.has(v.id), false);
});

for (const [status, headers] of [[206, chunked], [200, { ...chunked, "content-type": "text/html" }],
  [200, { ...chunked, "content-range": "bytes 0-2/6" }]]) {
  test("pas de cache pour " + status + " " + (headers["content-range"] || headers["content-type"]), async (t) => {
    const v = await source(t, (res, n) => {
      res.writeHead(n === 1 ? status : 200, n === 1 ? headers : chunked);
      res.end(n === 1 ? "abc" : "abcdef");
    });
    assert.equal(await (await v.get()).text(), "abcdef");
    assert.equal(v.hits(), 2);
    assert.equal(vcache.has(v.slot), false);
  });
}

for (const mode of ["vide", "coupé", "trop gros", "bloqué"]) {
  test("flux " + mode + " sans taille : le relais ne sert aucun fragment du cache", async (t) => {
    const v = await source(t, (res, n, req) => {
      if (req.headers.range === "bytes=1-") {
        res.writeHead(206, { ...chunked, "content-range": "bytes 1-5/6" });
        return res.end("elais");
      }
      res.writeHead(200, chunked);
      if (n > 1) return res.end("relais");
      if (mode === "vide") return res.end();
      if (mode === "trop gros") return res.end(Buffer.alloc(8 * 1024 * 1024 + 1));
      res.write("début", () => { if (mode === "coupé") res.destroy(); });
    });
    assert.equal(await (await v.get()).text(), "relais");
    assert.equal(v.hits(), 2);
    assert.equal(vcache.has(v.slot), false);
    const broken = mode === "vide" || mode === "coupé";
    assert.equal(failedAt.has(v.id), broken);
    if (!broken) {
      assert.equal(await (await v.get("bytes=1-")).text(), "elais");
      assert.equal(v.hits(), 3);
      assert.equal(vcache.has(v.slot), false);
    }
  });
}
