const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const axios = require("axios");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wholiked-"));
process.env.STATE_DIRECTORY = dir;
process.env.TT_COOKIE = "test";
process.env.SLOTS = "2";
process.env.FFMPEG = path.join(dir, "absent");
axios.defaults.proxy = false;
const { server, take, keepList, convReady } = require("../server");

const pending = new Map();
const media = http.createServer((req, res) => {
  const id = req.url.slice(1);
  res.writeHead(200, { "content-type": "video/mp4", "content-length": 4 });
  res.write(id.slice(0, 2));
  pending.set(id, res);
});
before(async () => {
  await convReady;
  for (const s of [server, media]) await once(s.listen(0, "127.0.0.1"), "listening");
});
after(() => {
  for (const s of [server, media]) { s.close(); s.closeAllConnections(); }
  fs.rmSync(dir, { recursive: true, force: true });
});
const url = (s) => "http://127.0.0.1:" + s.address().port;
const clip = (id) => ({ id, author: id, play: url(media) + "/" + id });
const range = (n, end) => fetch(url(server) + "/v/" + n, {
  headers: { range: "bytes=0-" + end }, signal: AbortSignal.timeout(3000),
});

test("deux plages du même numéro lisent la même vidéo malgré un tour complet", async () => {
  const n = take(clip("abcd"));
  const first = await range(n, 3);
  assert.equal(first.status, 206);
  take(clip("efgh"));
  take(clip("ijkl"));
  assert.equal(await (await range(n, 1)).text(), "ab");
  assert.equal(take({ ...clip("wxyz"), id: "abcd" }), n);
  assert.equal(await (await range(n, 1)).text(), "ab");
  assert.equal(take(clip("mnop")), 1 - n);
  pending.get("abcd").end("cd");
  assert.equal(await first.text(), "abcd");
  assert.equal(take(clip("qrst")), n);
});

test("un tirage trop grand peut être réessayé dès que le dernier lecteur part", async (t) => {
  const n = take(clip("aaaa"));
  const other = take(clip("bbbb"));
  const closed = once(server, "request").then(([, res]) => once(res, "close"));
  const first = await range(n, 3);
  const second = await range(n, 2);
  const third = await range(other, 3);
  await first.body.cancel();
  await closed;

  const user = { id: "1", uniqueId: "test" };
  const data = { __DEFAULT_SCOPE__: { "webapp.user-detail": { userInfo: { user } } } };
  t.mock.method(axios, "get", async () => ({
    headers: {}, data: '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">' + JSON.stringify(data) + "</script>",
  }));
  keepList("L1", { t: Date.now(), list: [clip("cccc")] });
  keepList("R1", { t: Date.now(), list: [] });
  const register = async () => (await fetch(url(server) + "/u/test")).text();
  assert.match(await register(), /^ERROR\n/);
  assert.equal(take(clip("aaaa")), n);
  keepList("L1", { t: Date.now(), list: [clip("aaaa")] });
  assert.match(await register(), /^OK\n/);
  pending.get("aaaa").end("aa");
  assert.equal(await second.text(), "aaa");
  keepList("L1", { t: Date.now(), list: [clip("cccc")] });
  keepList("R1", { t: Date.now(), list: [clip("dddd")] });
  assert.match(await register(), /^ERROR\n/);
  pending.get("bbbb").end("bb");
  assert.equal(await third.text(), "bbbb");
  const result = await register();
  assert.match(result, /^OK\n/);
  assert.deepEqual([...result.matchAll(/^[LF]\|(\d+)\|/gm)].map((m) => m[1]).sort(), ["0", "1"]);
});
