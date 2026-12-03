import { expect, test } from "bun:test";
import { Effect } from "effect";
import { documentText } from "../src/document-text";
import { pdf, word } from "../src/file-validation";
import { extractOffice, maximumTextCharacters } from "../src/office-text";
import { textPage } from "../src/text-page";
import { documentFixtures, officeFixture, wordFixture } from "./document-fixtures";

test("byte offsets preserve BOMs, CRLF, trailing whitespace and every Unicode boundary", () => {
  for (const character of ["é", "€", "🪐"]) {
    for (let split = 1; split < Buffer.byteLength(character); split++) {
      const source = "a".repeat(1536 - split) + character + "\uFEFF\r\n ";
      const bytes = Buffer.from(source);
      const first = Effect.runSync(textPage(bytes.subarray(0, 1537), bytes.length, 0, null));
      expect(first.nextOffset).toBe(1536 - split);
      const offset = first.nextOffset!;
      const last = Effect.runSync(textPage(bytes.subarray(offset), bytes.length, offset, null));
      expect(last.nextOffset).toBeNull();
      expect(first.text + last.text).toBe(source);
      const middle = offset + 1;
      expect(() =>
        Effect.runSync(textPage(bytes.subarray(middle), bytes.length, middle, null)),
      ).toThrow();
    }
  }
  for (const source of ["", "\uFEFFHello\r\n", "\uFEFF"]) {
    const bytes = Buffer.from(source);
    expect(Effect.runSync(textPage(bytes, bytes.length, 0, 7))).toEqual({
      text: source,
      offset: 0,
      nextOffset: null,
      revision: 7,
    });
  }
});

for (const { contentType, name, bytes, expected } of documentFixtures) {
  test.skipIf(contentType === pdf && !Bun.which("pdftotext"))(
    `read ${name} into a bounded text projection`,
    async () => {
      const result = await documentText(name, contentType, async () => bytes);
      const text = new TextDecoder().decode(result.bytes);
      expect(text).toContain(expected);
      expect(result.truncated).toBeFalse();
    },
  );
}

test("Word extraction stops on a Unicode boundary", () => {
  const prefix = "a".repeat(maximumTextCharacters - 1);
  expect(extractOffice(word, wordFixture(prefix + "🌕 remainder"))).toEqual({
    text: prefix,
    truncated: true,
  });
});

test("document admission coalesces cold reads before opening storage", async () => {
  let loads = 0;
  const bytes = wordFixture();
  const load = async () => {
    loads++;
    return bytes;
  };
  const results = await Promise.all([
    documentText("shared cold document", word, load),
    documentText("shared cold document", word, load),
  ]);
  expect(results[0]).toBe(results[1]);
  expect(loads).toBe(1);
});

test("Word extraction recognises a UTF-16LE XML part", () => {
  expect(extractOffice(word, wordFixture("Example Ω", true)).text).toBe("Example Ω\n");
});

test("Office extraction refuses document type declarations", () => {
  const bytes = officeFixture({
    "word/document.xml": '<!DOCTYPE document SYSTEM "file:///example.xml"><document/>',
  });
  expect(() => extractOffice(word, bytes)).toThrow("cannot contain a document type");
});
