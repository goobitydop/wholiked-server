const { after, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wholiked-"));
process.env.STATE_DIRECTORY = dir;
process.env.FFMPEG = path.join(dir, "absent");
process.env.TT_COOKIE = "test";
const { markPlayed, savePlayed, fetchList, keepList, convReady } = require("../server");
after(async () => {
  await convReady;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("réessayer la sauvegarde après une panne sans attendre une autre lecture", () => {
  const file = path.join(dir, "played.json");
  const t = Date.now();
  markPlayed("91000", t);
  savePlayed();
  markPlayed("92000", t + 1);
  fs.mkdirSync(file + ".tmp");
  savePlayed();
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), [["91000", t]]);
  fs.rmdirSync(file + ".tmp");
  savePlayed();
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), [["91000", t], ["92000", t + 1]]);
});

test("un autre lien vers le même TikTok n'en fait pas une vidéo inédite", async () => {
  const id = "7900000000000000001";
  markPlayed(id);
  const fresh = Array.from({ length: 25 }, (_, n) => ({ id: String(10000 + n) }));
  keepList("L42", { t: Date.now(), list: [{ id, play: "https://example.invalid/nouveau" }, ...fresh] });
  const draw = await fetchList("L", "42", "");
  assert.deepEqual(draw.map((v) => v.id).sort(), fresh.map((v) => v.id));
});
