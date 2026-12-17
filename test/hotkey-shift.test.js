const test = require("node:test");
const assert = require("node:assert/strict");
const { Hotkey, parse } = require("../app/hotkey");

for (const platform of ["darwin", "win32", "linux"]) {
  test(`${platform}: Shift+F must not be an ordinary typing shortcut`, () => {
    assert.equal(parse("Shift+F", platform), null);
  });
  test(`${platform}: function keys and modified F remain valid`, () => {
    for (let i = 1; i <= 24; i++) {
      assert.deepEqual(parse(`Shift+F${i}`, platform), {
        keys: ["Shift"],
        key: `F${i}`,
      });
    }
    assert.ok(parse("Control+Shift+F", platform));
    for (const key of ["A", "1", "Space", "F0", "F25"]) {
      assert.equal(parse(`Shift+${key}`, platform), null);
    }
  });
}

test("rejecting Shift+F restores the previous registered shortcut", async () => {
  const held = new Set();
  const keys = {
    register: (key) => !held.has(key) && !!held.add(key),
    unregister: (key) => held.delete(key),
    isRegistered: (key) => held.has(key),
  };
  const hotkey = new Hotkey(keys, () => {}, { platform: "win32" });
  await hotkey.start("Control+Space");
  hotkey.pause();
  assert.deepEqual(await hotkey.change("Shift+F"), { error: "unsuitable" });
  assert.deepEqual([...held], ["Control+Space"]);
  assert.equal(hotkey.current, "Control+Space");
});
