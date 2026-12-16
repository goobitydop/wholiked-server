const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wholiked-"));
process.env.STATE_DIRECTORY = dir;
process.env.TT_COOKIE = "test";
process.env.SLOTS = "4";
process.env.no_proxy = "127.0.0.1";
process.env.FFMPEG = path.join(dir, "absent");
const { server, inherit, take, slotUse, convReady } = require("../server");
after(async () => {
  await convReady;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function listen(t, state) {
  const srv = state ? http.createServer((req, res) => res.end(JSON.stringify(state))) : server;
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  return "http://127.0.0.1:" + srv.address().port;
}

test("le relais conserve l'ordre et les dates d'utilisation après une réinscription", async (t) => {
  const base = await listen(t);
  for (const id of ["a", "b", "c", "b"]) take({ id });
  const dates = [...slotUse];
  const key = crypto.createHash("sha256").update("wholiked-relais:test").digest("hex").slice(0, 32);
  const state = await (await fetch(base + "/state?k=" + key)).json();
  assert.equal(state.nextSlot, 3);

  const ancien = await listen(t, state);
  take({ id: "c" });
  await inherit(ancien);
  const reprise = [...slotUse];
  assert.deepEqual(["d", "e", "f", "g"].map((id) => take({ id })), [3, 0, 2, 1]);
  assert.deepEqual(reprise, dates);
});

test("un relais ancien ou incomplet reprend le tour à partir de nextSlot", async (t) => {
  const state = { slots: [null, null, null, null], nextSlot: 2 };
  const ancien = await listen(t, state);
  for (const fin of [undefined, null, [1, 5], [4, 5], [3, -1], [3, "5"], [3, 1.5]]) {
    if (fin !== undefined) state.slotUse = [[0, 1], [1, 2], [2, 3], fin];
    await inherit(ancien);
    assert.deepEqual([...slotUse.keys()], [2, 3, 0, 1]);
    assert.equal(take({ id: "nouveau" }), 2);
  }
  state.nextSlot = -1;
  await inherit(ancien);
  assert.deepEqual([...slotUse.keys()], [0, 1, 2, 3]);
});
