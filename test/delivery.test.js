const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { setImmediate: tick } = require("node:timers/promises");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wholiked-"));
process.env.STATE_DIRECTORY = dir;
process.env.TT_COOKIE = "test";
process.env.FFMPEG = path.join(dir, "ffmpeg-absent");
process.env.SLOTS = "128";
require("axios").defaults.proxy = false;
const { server, convReady, take, playedAt, failedAt, relaysNow } = require("../server");

async function listen(s) {
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return "http://127.0.0.1:" + s.address().port;
}
function close(s) { s.close(); s.closeAllConnections(); }
let base;
test.before(async () => { base = await listen(server); });
test.after(async () => {
  close(server);
  await convReady;
  fs.rmSync(dir, { recursive: true, force: true });
});

let nextId = 10000;
async function video(t, serve) {
  const origin = http.createServer(serve);
  const id = String(++nextId), play = await listen(origin);
  t.after(() => close(origin));
  const url = base + "/v/" + take({ id, play });
  return { id, get: (range, method = "GET") => fetch(url, {
    method, headers: range ? { range } : {}, signal: AbortSignal.timeout(3000),
  }) };
}

// La premiere requete annonce un fichier de 100 Mo pour forcer le relais sans allouer le fichier.
function relay(t, serve) {
  let first = true;
  return video(t, (req, res) => {
    if (!first) return serve(req, res);
    first = false;
    res.writeHead(200, { "content-type": "video/mp4", "content-length": 100000000 });
    res.flushHeaders();
  });
}

test("cache : HEAD ne compte pas comme lecture, puis GET sert les octets demandes", async (t) => {
  const { id, get } = await video(t, (req, res) => {
    res.writeHead(200, { "content-type": "video/mp4", "content-length": 6 });
    res.end("abcdef");
  });
  const head = await get(null, "HEAD");
  assert.equal(head.headers.get("cache-control"), "no-store");
  assert.equal(head.headers.get("content-length"), "6");
  assert.equal(playedAt.has(id), false);
  assert.equal((await get("bytes=1-", "HEAD")).status, 200);
  const invalid = await get("bytes=6-");
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("content-range"), "bytes */6");
  assert.equal(playedAt.has(id), false);
  for (const [range, span, body] of [["bytes=1-3", "1-3", "bcd"], ["bytes=-2", "4-5", "ef"], ["bytes=3-", "3-5", "def"]]) {
    const r = await get(range);
    assert.equal(r.status, 206);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.headers.get("content-range"), "bytes " + span + "/6");
    assert.equal(await r.text(), body);
  }
  assert.equal(playedAt.has(id), true);
});

test("cache : le depart du lecteur ne valide pas la lecture et laisse le cache utilisable", async (t) => {
  let upstream;
  const { id, get } = await video(t, (req, res) => {
    upstream = res;
    res.writeHead(200, { "content-type": "video/mp4", "content-length": 6 });
    res.write("abc");
  });
  const closed = once(server, "request").then(([, res]) => once(res, "close"));
  const reader = (await get()).body.getReader();
  await reader.read();
  await reader.cancel();
  await closed;
  await tick();
  assert.equal(playedAt.has(id), false);
  upstream.end("def");
  const results = await Promise.all(Array.from({ length: 12 }, async () => (await get()).text()));
  assert.deepEqual(results, Array(12).fill("abcdef"));
  assert.equal(playedAt.has(id), true);
});

test("relais : HEAD ignore Range et seul le GET termine compte", async (t) => {
  const { id, get } = await relay(t, (req, res) => {
    const h = { "content-type": "application/octet-stream" };
    if (req.headers.range === "bytes=2-") {
      res.writeHead(206, { ...h, "content-length": 4, "content-range": "bytes 2-5/6" });
      return res.end("cdef");
    }
    res.writeHead(200, { ...h, "content-length": 6 });
    res.end("abcdef");
  });
  const head = await get("bytes=2-", "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "6");
  assert.equal(playedAt.has(id), false);
  assert.equal(failedAt.has(id), false);
  const r = await get("bytes=2-");
  assert.equal(r.status, 206);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.get("content-range"), "bytes 2-5/6");
  assert.equal(await r.text(), "cdef");
  assert.equal(playedAt.has(id), true);
});

test("relais : une coupure en cours de lecture ferme aussitot la reponse", async (t) => {
  let upstream;
  const { id, get } = await relay(t, (req, res) => {
    upstream = res;
    res.writeHead(200, { "content-type": "video/mp4", "content-length": 6 });
    res.write("abc");
  });
  const closed = once(server, "request").then(([, res]) => once(res, "close"));
  const reader = (await get()).body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "abc");
  upstream.destroy();
  await assert.rejects(reader.read(), { name: "TypeError" });
  await closed;
  await tick();
  assert.equal(relaysNow(), 0);
  assert.equal(playedAt.has(id), false);
});

test("relais : une coupure avant les en-tetes renvoie 502", async (t) => {
  const { id, get } = await relay(t, (req, res) => res.destroy());
  const r = await get();
  assert.equal(r.status, 502);
  assert.equal(await r.text(), "");
  assert.equal(playedAt.has(id), false);
});

test("une page HTML ne devient pas une video", async (t) => {
  const { id, get } = await video(t, (req, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<html>indisponible</html>");
  });
  const r = await get();
  assert.equal(r.status, 502);
  assert.equal(await r.text(), "");
  assert.equal(playedAt.has(id), false);
});

test("une video binary/octet-stream reste lisible", async (t) => {
  const { get } = await video(t, (req, res) => {
    res.setHeader("content-type", "binary/octet-stream");
    res.end("abcdef");
  });
  const r = await get();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(await r.text(), "abcdef");
});

for (const tail of ["", "cd", "cde"]) {
  test("relais : 206 sans Content-Length, " + (2 + tail.length) + " octets pour 4 annonces", async (t) => {
    let upstream;
    const { id, get } = await relay(t, (req, res) => {
      upstream = res;
      res.writeHead(206, { "content-type": "video/mp4", "content-range": "bytes 0-3/6" });
      res.write("ab");
    });
    const r = await get("bytes=0-3");
    assert.equal(r.status, 206);
    assert.equal(r.headers.get("content-range"), "bytes 0-3/6");
    upstream.end(tail);
    if (tail === "cd") assert.equal(await r.text(), "abcd");
    else await assert.rejects(r.text(), { name: "TypeError" });
    assert.equal(playedAt.has(id), tail === "cd");
  });
}

for (const span of [null, "bytes 5-2/6", "bytes 2-6/6", "bytes 2-3/6"]) {
  test("relais : reponse 206 avec Content-Range absent ou incoherent (" + span + ")", async (t) => {
    const { id, get } = await relay(t, (req, res) => {
      if (span) res.setHeader("content-range", span);
      res.writeHead(206, { "content-type": "video/mp4", "content-length": 4 });
      res.end("cdef");
    });
    assert.equal((await get("bytes=2-")).status, 502);
    assert.equal(playedAt.has(id), false);
  });
}

test("relais : un flux vide sans longueur annoncee ne compte pas comme lecture", async (t) => {
  const { id, get } = await relay(t, (req, res) => {
    res.writeHead(200, { "content-type": "video/mp4", "transfer-encoding": "chunked" });
    res.end();
  });
  assert.equal(await (await get()).text(), "");
  assert.equal(playedAt.has(id), false);
});

for (const status of [404, 410, 416]) {
  test("relais : conserve le statut " + status + " sans envoyer la page d'erreur", async (t) => {
    const { id, get } = await relay(t, (req, res) => {
      if (status === 416) res.setHeader("content-range", "bytes */6");
      res.writeHead(status, { "content-type": "text/plain" });
      res.end("erreur");
    });
    const r = await get("bytes=6-");
    assert.equal(r.status, status);
    if (status === 416) assert.equal(r.headers.get("content-range"), "bytes */6");
    assert.equal(await r.text(), "");
    assert.equal(playedAt.has(id), status !== 416);
  });
}
