const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wholiked-"));
process.env.STATE_DIRECTORY = dir;
process.env.TT_COOKIE = "test";
process.env.FFMPEG = path.join(dir, "absent");
process.env.FIRST_MS = "60000";
const { fetchList, lists, convReady } = require("../server");
after(async () => {
  await convReady;
  fs.rmSync(dir, { recursive: true, force: true });
});

const video = { id: "10001", author: { uniqueId: "test" }, video: { playAddr: "https://example.invalid/1" } };
const page = { statusCode: 0, itemList: [video] };

test("une première page illisible permet de réessayer sans annoncer des likes privés", async () => {
  for (const data of [{}, "<html>erreur</html>", "", { statusCode: 0, itemList: "erreur" }]) {
    await assert.rejects(fetchList("L", "1", "", async () => data), /likes/i);
    assert.equal(lists.has("L1"), false);
  }
  const draw = await fetchList("L", "1", "", async () => page);
  assert.deepEqual(draw.map((v) => v.id), [video.id]);
});

test("une liste vide ou un statut sans liste conserve la réponse habituelle", async () => {
  for (const data of [{ statusCode: 0, itemList: [] }, { statusCode: 1 }]) {
    assert.equal((await fetchList("L", "2", "", async () => data)).length, 0);
  }
});

test("une page suivante illisible et des republications absentes laissent les likes jouables", async () => {
  const pages = [{ ...page, hasMore: true, cursor: 1 }, {}];
  const draw = await fetchList("L", "3", "", async () => pages.shift());
  assert.deepEqual(draw.map((v) => v.id), [video.id]);
  assert.equal((await fetchList("R", "3", "", async () => "")).length, 0);
});
