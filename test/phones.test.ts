import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isPaired, loadPhones, newPhone, phoneName, savePhones } from "../src/phones.ts";

test("phone name is the device and browser from the user agent", () => {
  const names = {
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1":
      "iPhone · Safari",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/131.0 Mobile/15E148 Safari/604.1":
      "iPhone · Chrome",
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36": "Android · Chrome",
    "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1":
      "iPad · Safari",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7; rv:133.0) Gecko/20100101 Firefox/133.0": "Mac · Firefox",
    "curl/8.7.1": "Browser",
  };
  for (const [agent, name] of Object.entries(names)) assert.equal(phoneName(agent), name, agent);
});

test("a phone key is paired only while its hash is stored", () => {
  const { key, phone } = newPhone("iPhone · Safari", "2026-12-02T09:00:00.000Z");
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.notEqual(phone.hash, key);
  assert.ok(isPaired([phone], key));
  assert.ok(!isPaired([phone], newPhone("x", "y").key));
  assert.ok(!isPaired([phone], ""));
  assert.ok(!isPaired([], key));
});

test("phones are saved readable by the owner only and load back", () => {
  const path = join(mkdtempSync(join(tmpdir(), "docket-phones-")), "phones.json");
  assert.deepEqual(loadPhones(path), []);
  const { phone } = newPhone("Android · Chrome", "2026-12-02T09:00:00.000Z");
  savePhones(path, [phone]);
  assert.deepEqual(loadPhones(path), [phone]);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});
