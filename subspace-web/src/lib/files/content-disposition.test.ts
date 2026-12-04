import { describe, expect, it } from "vitest";

import {
  decodeExtendedValue,
  dispositionFileName,
  dispositionParameters,
  parseContentDisposition,
} from "./content-disposition.ts";

describe("parseContentDisposition", () => {
  it("reads the API's header, which carries only filename*", () => {
    expect(
      parseContentDisposition(
        "attachment; filename*=UTF-8''Quarterly%20plan%20%E2%80%93%20v2.pdf",
      ),
    ).toStrictEqual({
      type: "attachment",
      fileName: "Quarterly plan – v2.pdf",
    });
  });

  it("reads a plain filename, quoted or not", () => {
    expect(dispositionFileName('inline; filename="plan.pdf"')).toBe("plan.pdf");
    expect(dispositionFileName("attachment; filename=plan.pdf")).toBe(
      "plan.pdf",
    );
    expect(dispositionFileName("attachment;filename=plan.pdf;size=3")).toBe(
      "plan.pdf",
    );
  });

  it("prefers filename* over filename, in either order", () => {
    expect(
      dispositionFileName(
        "attachment; filename=\"a_b.txt\"; filename*=UTF-8''a%C3%A9b.txt",
      ),
    ).toBe("aéb.txt");
    expect(
      dispositionFileName(
        "attachment; filename*=UTF-8''a%C3%A9b.txt; filename=\"a_b.txt\"",
      ),
    ).toBe("aéb.txt");
  });

  it("falls back to filename when filename* does not decode", () => {
    expect(
      dispositionFileName(
        "attachment; filename*=UTF-8''%E2%28; filename=plain.txt",
      ),
    ).toBe("plain.txt");
    expect(
      dispositionFileName(
        "attachment; filename*=UTF-8''bad%zz; filename=plain.txt",
      ),
    ).toBe("plain.txt");
    expect(
      dispositionFileName(
        "attachment; filename*=KOI8-R''x; filename=plain.txt",
      ),
    ).toBe("plain.txt");
    expect(
      dispositionFileName(
        "attachment; filename*=nocharset; filename=plain.txt",
      ),
    ).toBe("plain.txt");
  });

  it("keeps a ; or filename* inside a quoted name as part of the name", () => {
    expect(
      dispositionFileName(
        "attachment; filename=\"a;filename*=UTF-8''evil.exe\"; x=1",
      ),
    ).toBe("a;filename*=UTF-8''evil.exe");
  });

  it("unescapes quoted strings", () => {
    expect(
      dispositionFileName(String.raw`attachment; filename="say \"hi\".txt"`),
    ).toBe('say "hi".txt');
  });

  it("takes the rest of the header for an unclosed quote", () => {
    expect(dispositionFileName('attachment; filename="open.txt')).toBe(
      "open.txt",
    );
  });

  it("reads ISO-8859-1 extended values", () => {
    expect(
      dispositionFileName("attachment; filename*=iso-8859-1'en'caf%E9.txt"),
    ).toBe("café.txt");
  });

  it("is case-insensitive for names and keeps the first of a repeated parameter", () => {
    expect(
      dispositionFileName('ATTACHMENT; FILENAME="one.txt"; filename="two.txt"'),
    ).toBe("one.txt");
    expect(parseContentDisposition('ATTACHMENT; FILENAME="one.txt"').type).toBe(
      "attachment",
    );
  });

  it.each([
    ['attachment; filename="../../etc/passwd"', "passwd"],
    [String.raw`attachment; filename="C:\\temp\\plan.pdf"`, "plan.pdf"],
    ["attachment; filename*=UTF-8''invoice%E2%80%AEfdp.exe", "invoicefdp.exe"],
    ["attachment; filename*=UTF-8''a%0Ab.txt", "ab.txt"],
  ])("keeps only the bare, clean name in %s", (header, name) => {
    expect(dispositionFileName(header)).toBe(name);
  });

  it.each([
    null,
    "",
    "attachment",
    'attachment; filename=""',
    'attachment; filename=".."',
    "attachment; filename*=UTF-8''..%2F",
    "attachment; filename",
  ])("gives no name for %s", (header) => {
    expect(dispositionFileName(header)).toBeNull();
  });

  it("survives malformed headers", () => {
    expect(parseContentDisposition("; ; =; filename=ok.txt")).toStrictEqual({
      type: null,
      fileName: "ok.txt",
    });
    expect(parseContentDisposition("filename=x.txt").type).toBeNull();
    expect(dispositionFileName("attachment; junk; filename=ok.txt")).toBe(
      "ok.txt",
    );
    expect(dispositionFileName("attachment;;;filename = spaced.txt ;")).toBe(
      "spaced.txt",
    );
  });
});

describe("dispositionParameters", () => {
  it("lists parameters by lower-case name", () => {
    expect([
      ...dispositionParameters('inline; Name="a"; size=12'),
    ]).toStrictEqual([
      ["name", "a"],
      ["size", "12"],
    ]);
  });
});

describe("decodeExtendedValue", () => {
  it("decodes UTF-8 and refuses raw non-ASCII", () => {
    expect(decodeExtendedValue("utf-8'en-GB'%C2%A3")).toBe("£");
    expect(decodeExtendedValue("UTF-8''£")).toBeNull();
  });
});
