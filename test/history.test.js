const { after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setImmediate: tick } = require("node:timers/promises");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wholiked-"));
process.env.STATE_DIRECTORY = dir;
process.env.FFMPEG = path.join(dir, "absent");
process.env.TT_COOKIE = "test";
process.env.LIKES_SCAN_MAX = "300";
process.env.FIRST_MS = "60000";
const { fetchList, lists, bgNow, convReady } = require("../server");
after(async () => {
  await convReady;
  fs.rmSync(dir, { recursive: true, force: true });
});

function page(n, cursor = n + 1) {
  const itemList = Array.from({ length: 30 }, (_, i) => {
    const id = String(10000 + n * 30 + i);
    return { id, author: { uniqueId: "test" }, video: { playAddr: "https://example.invalid/" + id } };
  });
  return { statusCode: 0, itemList, hasMore: true, cursor };
}

test("les anciennes pages arrivent après la réponse, sans agrandir le cache", { timeout: 5000 }, async (t) => {
  let calls = 0, resume;
  const pending = new Promise((resolve) => { resume = resolve; });
  const getPage = async () => {
    const n = calls++;
    if (n === 7) await pending;
    return page(n);
  };
  const first = await fetchList("L", "1", "", getPage);
  assert.equal(first.length, 25);
  assert.ok(first.every((v) => +v.id < 10210));
  await tick();
  assert.equal(calls, 8);
  assert.deepEqual(bgNow(), [1, 0]);

  // Remplacer des positions connues du réservoir pour vérifier le prochain tirage.
  t.mock.method(crypto, "randomInt", (max) => max > 200 ? max - 201 : max - 1);
  resume();
  await tick();
  assert.equal(calls, 10);
  assert.deepEqual(bgNow(), [0, 0]);
  const pool = lists.get("L1").list;
  assert.equal(pool.length, 200);
  assert.equal(new Set(pool.map((v) => v.id)).size, 200);
  assert.ok(pool.some((v) => +v.id < 10200));
  const next = await fetchList("L", "1", "", getPage);
  assert.ok(next.some((v) => +v.id >= 10210));
  assert.equal(calls, 10);
});

test("un curseur qui tourne en boucle interrompt la lecture", async () => {
  let n = 0;
  const draw = await fetchList("L", "2", "", async () => page(n++, 10));
  assert.equal(n, 2);
  assert.equal(draw.total, 60);
});

test("les republications conservent la profondeur actuelle", async () => {
  let n = 0;
  const draw = await fetchList("R", "3", "", async () => page(n++));
  assert.equal(n, 7);
  assert.equal(draw.length, 25);
  assert.equal(draw.total, 210);
});

test("sans vidéo lisible, la recherche approfondie ne prolonge pas l'inscription", async () => {
  await convReady;
  let n = 0;
  const draw = await fetchList("L", "5", "", async () => {
    const data = page(n++);
    for (const v of data.itemList) v.imagePost = {};
    return data;
  });
  assert.equal(n, 7);
  assert.equal(draw.total, 0);
  assert.deepEqual(bgNow(), [0, 0]);
});

test("un refus sur une page ancienne préserve les vidéos déjà disponibles", async () => {
  let n = 0;
  const draw = await fetchList("L", "4", "", async () => {
    if (n === 7) { n++; throw new Error("indisponible"); }
    return page(n++);
  });
  await tick();
  assert.equal(n, 8);
  assert.equal(draw.length, 25);
  assert.equal(lists.get("L4").list.length, 200);
  assert.deepEqual(bgNow(), [0, 0]);
});
