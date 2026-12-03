import { expect, test } from "bun:test";
import { sqliteComparisonKey } from "../src/db/sqlite-lowercase";

test("keeps the reference locale's scalar mapping without normalising text", () => {
  expect(sqliteComparisonKey("İZMİR ÄÖ ẞ Б Σ ΟΣ")).toBe("izmir äö ß б σ οσ");
  expect(sqliteComparisonKey("É/E\u0301/Ⓐ/\u{10570}")).toBe("é/e\u0301/Ⓐ/\u{10570}");
  expect(sqliteComparisonKey("\u{10400} 🙂")).toBe("\u{10428} 🙂");
});

test("matches every lowercase mapping from the pinned PostgreSQL image", () => {
  const hash = new Bun.CryptoHasher("sha256");
  let changed = 0;
  for (let point = 1; point <= 0x10ffff; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue;
    const original = String.fromCodePoint(point);
    const lower = sqliteComparisonKey(original);
    if (lower === original) continue;
    changed++;
    hash.update(`${point.toString(16)}=${Buffer.from(lower).toString("hex")}\n`);
  }
  expect(changed).toBe(1364);
  expect(hash.digest("hex")).toBe(
    "10d30afbd939df1b1a2a0133b14a3e9f6136fc1b0a09c55f5078c0a8fb0baad9",
  );
});
