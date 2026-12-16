const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wholiked-"));
process.env.STATE_DIRECTORY = dir;
process.env.TT_COOKIE = "test";
process.env.SLOTS = "4096";
process.env.FFMPEG = path.join(dir, "absent");
process.env.NO_PROXY = "127.0.0.1";
const { server, take, jobs, convReady, convTune } = require("../server");

const media = http.createServer((req, res) => {
  const id = req.url.slice(1);
  res.writeHead(200, { "content-type": "video/mp4", "content-length": id.length });
  res.end(id);
});

before(async () => {
  await convReady;
  for (const s of [server, media]) await once(s.listen(0, "127.0.0.1"), "listening");
});

after(async () => {
  for (const s of [server, media]) await new Promise((resolve) => s.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

function clip(id) {
  return { id, play: `http://127.0.0.1:${media.address().port}/${id}` };
}

function image(id, alt) {
  return { id, conv: "images", play: "images:" + id, alt };
}

function conversion(id) {
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const job = { state: "", t0: Date.now(), ips: new Set(), done, file: path.join(dir, id) };
  jobs.set(id, job);
  return (state) => {
    if (state === "ok") fs.writeFileSync(job.file, id);
    job.state = state;
    finish();
  };
}

async function read(slot, ip = "192.0.2.1") {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/v/${slot}`, {
    headers: { "x-forwarded-for": ip }, signal: AbortSignal.timeout(4000),
  });
  return [res.status, await res.text()];
}

test("deux joueurs partagent le numéro, pas leurs remplaçantes", async () => {
  const slot = take(image("10001", clip("20001")));
  assert.equal(take(image("10001", clip("20002"))), slot);
  assert.equal(take(image("10001", clip("20001"))), slot);
  conversion("10001")("ko");
  assert.deepEqual(await read(slot), [404, ""]);
});

test("une nouvelle inscription peut retirer la remplaçante pendant la conversion", async () => {
  const slot = take(image("10002", clip("20003")));
  const finish = conversion("10002");
  server.once("request", () => { take(image("10002")); finish("ko"); });
  assert.deepEqual(await read(slot), [404, ""]);
});

test("une remplaçante déjà numérotée ne prend pas un deuxième numéro", async () => {
  const alt = clip("20004");
  const slot = take(image("10003", alt));
  const other = take(alt);
  conversion("10003")("ko");
  assert.deepEqual(await read(slot), [404, ""]);
  assert.deepEqual(await read(other), [200, "20004"]);
});

test("préchargement et lecture gardent la même remplaçante malgré une conversion tardive", async () => {
  const v = image("10004", clip("20005"));
  const slot = take(v);
  assert.equal(take({ ...v }), slot);
  convTune({ wait: 3000, live: 0 });
  const finish = conversion(v.id);
  const started = once(server, "request");
  const preload = read(slot);
  await started;
  const live = await read(slot, "192.0.2.2");
  finish("ok");
  assert.deepEqual(live, [200, "20005"]);
  assert.deepEqual(await preload, [200, "20005"]);
  assert.deepEqual(await read(slot), [200, "20005"]);
  assert.equal(take(v.alt), slot);
});

test("sans remplaçante, le délai inclut la file et une lecture ultérieure peut réussir", async () => {
  const slot = take(image("10005"));
  convTune({ wait: 0 });
  const finish = conversion("10005");
  server.once("request", () => setImmediate(() => finish("ok")));
  assert.deepEqual(await read(slot), [404, ""]);
  assert.deepEqual(await read(slot), [200, "10005"]);
});

test("un joueur seul conserve sa remplaçante en cas d'échec", async () => {
  const slot = take(image("10006", clip("20006")));
  conversion("10006")("ko");
  assert.deepEqual(await read(slot), [200, "20006"]);
});

test("douze lecteurs reçoivent le même clip de secours", async () => {
  const v = image("10007", clip("20007"));
  const slot = take(v);
  assert.equal(take({ ...v }), slot);
  convTune({ wait: 3000, live: 1000 });
  const finish = conversion(v.id);
  let count = 0;
  function onRequest() {
    if (++count === 12) finish("ko");
  }
  server.on("request", onRequest);
  try {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => read(slot, "192.0.2." + (i + 1))));
    for (const result of results) assert.deepEqual(result, [200, "20007"]);
    assert.equal(take(v.alt), slot);
  } finally { server.off("request", onRequest); }
});
