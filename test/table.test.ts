import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseTable } from "../src/table.ts";

describe("parseTable", () => {
  test("csv keeps quoted separators, doubled quotes and line breaks inside a cell", () => {
    assert.deepEqual(parseTable('name,note\n"Lee, A","said ""hi""\nthen left"\n', ","), [
      ["name", "note"],
      ["Lee, A", 'said "hi"\nthen left'],
    ]);
  });

  test("crlf rows, a byte order mark and a missing last newline", () => {
    assert.deepEqual(parseTable("﻿a,b\r\n1,\r\n2,3", ","), [
      ["a", "b"],
      ["1", ""],
      ["2", "3"],
    ]);
  });

  test("tsv splits on tabs and keeps quotes as text", () => {
    assert.deepEqual(parseTable('series\tcount\n"ui"\t12\n', "\t"), [
      ["series", "count"],
      ['"ui"', "12"],
    ]);
  });

  test("empty text has no rows", () => {
    assert.deepEqual(parseTable("", ","), []);
  });
});
