import assert from "node:assert/strict";
import { test } from "node:test";
import { half, percent, ring } from "../src/charts.ts";

test("progress shapes draw no arc at zero and turn complete at 100", () => {
  assert.equal(percent(0, 0), 0);
  assert.equal(percent(2, 3), 67);
  assert.doesNotMatch(ring(0, 20, 3, false), /class="arc"/);
  assert.match(ring(40, 20, 3, false), /stroke-dasharray="40 100"/);
  assert.match(half(100, 30, 4, true), /class="half complete"/);
});
