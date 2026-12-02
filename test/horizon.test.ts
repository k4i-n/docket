import assert from "node:assert/strict";
import { test } from "node:test";
import { bucketStarts, span } from "../src/horizon.ts";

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

test("buckets are days up to a month, then weeks from Monday, then months", () => {
  const days = bucketStarts("2026-08-04", "2026-08-06");
  assert.deepEqual(days.starts, ["2026-08-04", "2026-08-05", "2026-08-06"]);
  assert.equal(days.label("2026-08-05"), "08-05");
  const weeks = bucketStarts("2026-05-20", "2026-08-06");
  assert.equal(weeks.starts.length, 12);
  assert.equal(weeks.starts[0], "2026-05-18");
  assert.equal(weeks.label("2026-05-18"), "week of 05-18");
  const months = bucketStarts("2025-01-15", "2026-08-06");
  assert.equal(months.starts.at(-1), "2026-08-01");
  assert.equal(months.label("2026-08-01"), "2026-08");
});
