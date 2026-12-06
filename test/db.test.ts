import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { all, openDb, transaction } from "../src/db.ts";

describe("transaction", () => {
  test("a failing inner transaction rolls back only its own writes", () => {
    const db = openDb(":memory:");
    db.exec("CREATE TABLE t(v TEXT)");
    transaction(db, () => {
      db.exec("INSERT INTO t VALUES ('outer')");
      assert.throws(() =>
        transaction(db, () => {
          db.exec("INSERT INTO t VALUES ('inner')");
          throw new Error("stop");
        }),
      );
    });
    assert.deepEqual(
      all<{ v: string }>(db, "SELECT v FROM t").map((r) => r.v),
      ["outer"],
    );
  });

  test("a failing outer transaction rolls back the inner one too", () => {
    const db = openDb(":memory:");
    db.exec("CREATE TABLE t(v TEXT)");
    assert.throws(() =>
      transaction(db, () => {
        transaction(db, () => db.exec("INSERT INTO t VALUES ('inner')"));
        throw new Error("stop");
      }),
    );
    assert.deepEqual(all(db, "SELECT v FROM t"), []);
  });
});
