import assert from "node:assert/strict";
import { test } from "node:test";
import { bucketStarts, span } from "../src/horizon.ts";

const TZ = "Asia/Tokyo";
const now = new Date("2026-08-06T03:00:00Z");

test("a day count starts that many days back", () => {
  assert.deepEqual(span("7d", now, TZ), {
    from: "2026-07-30T15:00:00.000Z",
    first: "2026-07-31",
    label: "in the last 7 days",
  });
});

test("this week starts on Monday", () => {
  assert.deepEqual(span("week", now, TZ), {
    from: "2026-08-02T15:00:00.000Z",
    first: "2026-08-03",
    label: "this week",
  });
});

test("this month starts on the first", () => {
  assert.deepEqual(span("month", now, TZ), {
    from: "2026-07-31T15:00:00.000Z",
    first: "2026-08-01",
    label: "this month",
  });
});

test("all time covers everything", () => {
  assert.deepEqual(span("all", now, TZ), { from: "", first: null, label: "all time" });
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
