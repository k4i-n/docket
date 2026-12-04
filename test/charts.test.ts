import assert from "node:assert/strict";
import { test } from "node:test";
import { bars, donut, lines, percent, ring } from "../src/charts.ts";

test("progress shapes draw no arc at zero and turn complete at 100", () => {
  assert.equal(percent(0, 0), 0);
  assert.equal(percent(2, 3), 67);
  assert.doesNotMatch(ring(0, 20, 3, false), /class="arc"/);
  assert.match(ring(40, 20, 3, false), /stroke-dasharray="40 100"/);
  assert.match(ring(100, 20, 3, true), /class="ring complete"/);
});

test("donut splits the circle by value, leaves out empty kinds and shows the total in its middle", () => {
  const html = donut(
    [
      { label: "Review", value: 3, tone: "violet" },
      { label: "Reply", value: 0, tone: "teal" },
      { label: "Due", value: 1, tone: "green" },
    ],
    4,
    96,
    12,
  );
  assert.deepEqual(
    [
      ...html.matchAll(/class="slice tone-(\w+)"[^>]*stroke-dasharray="([\d.]+) 100" stroke-dashoffset="(-?[\d.]+)"/g),
    ].map((m) => [m[1], m[2], m[3]]),
    [
      ["violet", "73.5", "0"],
      ["green", "23.5", "-75"],
    ],
  );
  assert.match(html, /<span class="donut-n">4<\/span>/);
  assert.match(donut([], 0, 96, 12), /class="donut is-empty"/);
});

test("bars stack each kind in a column scaled to the busiest one, with a tip per column", () => {
  const html = bars([
    { label: "08-05", parts: [{ label: "Steps", tone: "blue", n: 0 }] },
    {
      label: "08-06",
      parts: [
        { label: "Steps", tone: "blue", n: 3 },
        { label: "Replies", tone: "teal", n: 1 },
      ],
    },
  ]);
  assert.deepEqual(
    [...html.matchAll(/data-tip="([^"]+)"/g)].map((m) => m[1]),
    ["08-05 · none", "08-06 · Steps 3 · Replies 1"],
  );
  assert.match(html, /<i class="tone-blue" style="height:75%"><\/i><i class="tone-teal" style="height:25%"><\/i>/);
});

test("lines draw two series on one scale, a flat line for one point", () => {
  const html = lines(
    [
      { label: "08-05", a: 0, b: 4 },
      { label: "08-06", a: 2, b: 0 },
    ],
    ["in", "out"],
  );
  assert.match(html, /class="line-a" points="0,95 100,52.5"/);
  assert.match(html, /class="line-b" points="0,10 100,95"/);
  assert.match(html, /data-tip="08-06 · in 2 · out 0"/);
  assert.match(lines([{ label: "08-06", a: 1, b: 1 }], ["in", "out"]), /points="0,10 100,10"/);
});
