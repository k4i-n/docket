import assert from "node:assert/strict";
import { test } from "node:test";
import { combo, percent, ring, stack } from "../src/charts.ts";

test("progress shapes draw no arc at zero and turn complete at 100", () => {
  assert.equal(percent(0, 0), 0);
  assert.equal(percent(2, 3), 67);
  assert.doesNotMatch(ring(0, 20, 3, false), /class="arc"/);
  assert.match(ring(40, 20, 3, false), /stroke-dasharray="40 100"/);
  assert.match(ring(100, 20, 3, true), /class="ring complete"/);
});

test("stack sizes each part by its count, as tabs when it picks a list", () => {
  const parts = [
    { name: "inprogress", label: "In progress", count: 3, tone: "blue" },
    { name: "done", label: "Done", count: 40, tone: "green", grow: 0 },
  ];
  const plain = stack(parts);
  assert.match(plain, /<div class="stack"><span class="stack-part tone-blue" style="flex-grow:3">/);
  assert.match(plain, /In progress <span class="stack-n">3<\/span>/);
  assert.match(plain, /class="stack-part tone-green" style="flex-grow:0"/);
  const tabs = stack(parts, "tickets");
  assert.match(tabs, /<div class="stack" role="tablist" data-tabs="tickets">/);
  assert.match(tabs, /<button type="button" role="tab" class="stack-part tone-blue" data-tab="inprogress"/);
});

test("combo stacks the bars on a rounded scale, draws the rate on 0-100 and keeps one tip per point", () => {
  const html = combo(
    [
      {
        label: "08-05",
        rate: 100,
        bars: [{ tone: "blue", n: 3 }],
        tip: [{ tone: "accent", label: "Cleared", value: "100%" }],
      },
      {
        label: "08-06",
        rate: 50,
        bars: [
          { tone: "blue", n: 2 },
          { tone: "red", n: 0 },
        ],
        tip: [null],
      },
    ],
    "accent",
  );
  assert.match(
    html,
    /<span class="combo-col" style="height:60%"><i class="combo-part tone-blue" style="flex-grow:3"><\/i><\/span>/,
  );
  assert.match(
    html,
    /<span class="combo-col" style="height:40%"><i class="combo-part tone-blue" style="flex-grow:2"><\/i><\/span>/,
  );
  assert.doesNotMatch(html, /tone-red/);
  assert.match(html, /class="combo-tick" style="bottom:100%">5</);
  assert.match(html, /class="combo-tick" style="bottom:100%">100%</);
  assert.match(html, /<path class="combo-stroke" d="M25,0 C/);
  assert.match(html, /<i class="combo-dot tone-accent" style="top:50%"><\/i><span class="tip tip-left">/);
  assert.match(
    html,
    /<span class="tip-head">08-05<\/span><span class="tip-row"><i class="tip-dot tone-accent"><\/i><span>Cleared<\/span><b class="tip-n">100%<\/b>/,
  );
  assert.match(html, /<span class="tip-head">08-06<\/span><span class="tip-sep"><\/span>/);
  assert.match(html, /<span class="combo-xl">08-05<\/span><span class="combo-xl">today<\/span>/);
});
