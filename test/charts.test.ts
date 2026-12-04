import assert from "node:assert/strict";
import { test } from "node:test";
import { donut, lines, percent, ring } from "../src/charts.ts";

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

test("lines draw each series on one scale with a tip and a dot per point, a flat line for one point", () => {
  const html = lines(
    [
      { label: "08-05", values: [0, 4], tip: "08-05 · in 0 · out 4" },
      { label: "08-06", values: [2, 0], tip: "08-06 · in 2 · out 0" },
    ],
    ["orange", "green"],
    "today",
  );
  assert.match(html, /class="tone-orange" points="0,95 100,52.5"/);
  assert.match(
    html,
    /<i class="shade tone-orange" style="clip-path:polygon\(0% 95%,100% 52.5%,100% 100%,0% 100%\)"><\/i>/,
  );
  assert.match(html, /class="tone-green" points="0,10 100,95"/);
  assert.match(
    html,
    /<span data-tip="08-06 · in 2 · out 0"><i class="tone-orange" style="top:52.5%"><\/i><i class="tone-green" style="top:95%"><\/i><\/span>/,
  );
  assert.match(html, /<div class="axis"><span>08-05<\/span><span>today<\/span><\/div>/);
  assert.match(lines([{ label: "08-06", values: [1], tip: "" }], ["grey"], "today"), /points="0,10 100,10"/);
});
