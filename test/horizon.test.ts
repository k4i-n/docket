import assert from "node:assert/strict";
import { test } from "node:test";
import { series, span } from "../src/horizon.ts";

const TZ = "Asia/Tokyo";
const now = new Date("2026-08-06T03:00:00Z");

test("a day count starts that many days back and compares with the same length before it", () => {
  assert.deepEqual(span("7d", now, TZ), {
    from: "2026-07-30T15:00:00.000Z",
    first: "2026-07-31",
    previous: { from: "2026-07-23T15:00:00.000Z", to: "2026-07-30T15:00:00.000Z" },
    label: "in the last 7 days",
  });
});

test("this week starts on Monday and compares with the same days of last week", () => {
  assert.deepEqual(span("week", now, TZ), {
    from: "2026-08-02T15:00:00.000Z",
    first: "2026-08-03",
    previous: { from: "2026-07-26T15:00:00.000Z", to: "2026-07-30T15:00:00.000Z" },
    label: "this week",
  });
});

test("this month compares with the same days of last month, capped at its length", () => {
  assert.deepEqual(span("month", now, TZ).previous, {
    from: "2026-06-30T15:00:00.000Z",
    to: "2026-07-06T15:00:00.000Z",
  });
  assert.deepEqual(span("month", new Date("2026-03-31T03:00:00Z"), TZ).previous, {
    from: "2026-01-31T15:00:00.000Z",
    to: "2026-02-28T15:00:00.000Z",
  });
});

test("all time covers everything and has nothing to compare with", () => {
  assert.deepEqual(span("all", now, TZ), { from: "", first: null, previous: null, label: "all time" });
});

test("the series counts per day up to a month, then per week, then per month", () => {
  assert.deepEqual(series("2026-08-04", "2026-08-06", ["2026-08-04", "2026-08-06", "2026-08-06"]), [
    { day: "2026-08-04", n: 1, label: "08-04" },
    { day: "2026-08-05", n: 0, label: "08-05" },
    { day: "2026-08-06", n: 2, label: "08-06" },
  ]);
  const weeks = series("2026-05-20", "2026-08-06", ["2026-05-20", "2026-05-24", "2026-08-06"]);
  assert.equal(weeks.length, 12);
  assert.deepEqual(weeks[0], { day: "2026-05-18", n: 2, label: "week of 05-18" });
  assert.deepEqual(weeks.at(-1), { day: "2026-08-03", n: 1, label: "week of 08-03" });
  assert.deepEqual(series("2025-01-15", "2026-08-06", ["2025-01-20", "2026-08-01"]).at(-1), {
    day: "2026-08-01",
    n: 1,
    label: "2026-08",
  });
});
