import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { yaml } from "../src/yaml.ts";

describe("yaml", () => {
  test("a map prints plain values, leaves empty fields out and quotes what would read as another type", () => {
    assert.equal(
      yaml({ did: "d#2440", key: "FR-9#15", title: "Send the review files", n: 4, open: true, gone: null, why: "" }),
      "did: d#2440\nkey: FR-9#15\ntitle: Send the review files\nn: 4\nopen: true",
    );
    assert.equal(
      yaml({ a: "yes", b: "12", c: "a: b", d: " pad", e: "- x", f: "#1913", g: "x #y", h: "@me" }),
      'a: "yes"\nb: "12"\nc: "a: b"\nd: " pad"\ne: "- x"\nf: "#1913"\ng: "x #y"\nh: "@me"',
    );
  });

  test("long text is a block that keeps its lines", () => {
    assert.equal(yaml({ text: "line one\n\nline two" }), "text: |-\n  line one\n\n  line two");
    assert.equal(yaml({ text: "ends\n" }), "text: |\n  ends");
  });

  test("lists of maps, nested maps and empty containers", () => {
    assert.equal(
      yaml({
        items: [
          { key: "FR-9#1", title: "a" },
          { key: "FR-9#2", body: "x\ny" },
        ],
        next: { key: "FR-9#16" },
        none: [],
        empty: {},
      }),
      [
        "items:",
        "- key: FR-9#1",
        "  title: a",
        "- key: FR-9#2",
        "  body: |-",
        "    x",
        "    y",
        "next:",
        "  key: FR-9#16",
        "none: []",
        "empty: {}",
      ].join("\n"),
    );
    assert.equal(yaml(["a", ["b", "c"]]), "- a\n- - b\n  - c");
  });
});
