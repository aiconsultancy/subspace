import { describe, expect, it } from "vitest";

import {
  bareFileName,
  cleanFileName,
  isUnsafeNameCharacter,
  safeDownloadName,
  withExtension,
} from "./download-name.ts";

describe("cleanFileName", () => {
  it("removes control and bidirectional control characters", () => {
    expect(cleanFileName("invoice\u202Efdp.exe")).toBe("invoicefdp.exe");
    expect(cleanFileName("a\u0000b\u0007c\u007Fd\u0085e.txt")).toBe(
      "abcde.txt",
    );
    expect(cleanFileName("\u2066x\u2069\u200E\u200F\u061C.txt")).toBe("x.txt");
  });

  it("trims and keeps ordinary text", () => {
    expect(cleanFileName("  Plan – v2 ✓.pdf  ")).toBe("Plan – v2 ✓.pdf");
  });

  it("knows which characters are unsafe", () => {
    expect(isUnsafeNameCharacter("\t")).toBe(true);
    expect(isUnsafeNameCharacter("\u202D")).toBe(true);
    expect(isUnsafeNameCharacter("a")).toBe(false);
    expect(isUnsafeNameCharacter("\u00A0")).toBe(false);
  });
});

describe("bareFileName", () => {
  it("keeps only the last path part", () => {
    expect(bareFileName("../../etc/passwd")).toBe("passwd");
    expect(bareFileName(String.raw`C:\reports\plan.pdf`)).toBe("plan.pdf");
    expect(bareFileName("plan.pdf")).toBe("plan.pdf");
  });

  it("gives null for nothing usable", () => {
    expect(bareFileName(null)).toBeNull();
    expect(bareFileName("folder/")).toBeNull();
    expect(bareFileName("..")).toBeNull();
    expect(bareFileName("a/.")).toBeNull();
    expect(bareFileName("\u202E")).toBeNull();
  });
});

describe("withExtension", () => {
  it("adds the type's extension when the name lacks it", () => {
    expect(withExtension("plan", "application/pdf")).toBe("plan.pdf");
    expect(withExtension("photo", "image/jpg")).toBe("photo.jpg");
  });

  it("keeps a matching extension, or a name of an unknown type", () => {
    expect(withExtension("photo.jpeg", "image/jpeg")).toBe("photo.jpeg");
    expect(withExtension("Plan.PDF", "application/pdf")).toBe("Plan.PDF");
    expect(withExtension("blob", "application/octet-stream")).toBe("blob");
    expect(withExtension("blob", null)).toBe("blob");
  });

  it("keeps any extension the name already has", () => {
    // The API stores `.text` and code files as plain text.
    expect(withExtension("notes.text", "text/plain")).toBe("notes.text");
    expect(withExtension("deploy.yaml", "text/plain")).toBe("deploy.yaml");
    expect(withExtension("main.ts", "text/plain; charset=utf-8")).toBe(
      "main.ts",
    );
    expect(safeDownloadName("rates.csv", "text/plain")).toBe("rates.csv");
  });
});

describe("safeDownloadName", () => {
  it("strips folders and unsafe characters", () => {
    expect(safeDownloadName("../secret/invoice\u202Efdp.exe")).toBe(
      "invoicefdp.exe",
    );
  });

  it("replaces characters Windows refuses", () => {
    expect(safeDownloadName('What? <a> "b" | c*:d.txt')).toBe(
      "What_ _a_ _b_ _ c__d.txt",
    );
  });

  it("drops trailing dots and spaces", () => {
    expect(safeDownloadName("report. . ")).toBe("report");
  });

  it("guards Windows device names", () => {
    expect(safeDownloadName("CON")).toBe("_CON");
    expect(safeDownloadName("nul.txt")).toBe("_nul.txt");
    expect(safeDownloadName("com1.tar.gz")).toBe("_com1.tar.gz");
    expect(safeDownloadName("console.txt")).toBe("console.txt");
  });

  it("adds an extension for the type", () => {
    expect(safeDownloadName("plan", "application/pdf")).toBe("plan.pdf");
  });

  it("falls back to download", () => {
    expect(safeDownloadName(null)).toBe("download");
    expect(safeDownloadName("..")).toBe("download");
    expect(safeDownloadName("...")).toBe("download");
    expect(safeDownloadName("", "image/png")).toBe("download.png");
  });

  it("shortens long names and keeps the extension", () => {
    const name = safeDownloadName(`${"a".repeat(400)}.xlsx`);

    expect(name).toHaveLength(180);
    expect(name.endsWith("a.xlsx")).toBe(true);
  });

  it("counts characters, not code units, when shortening", () => {
    const name = safeDownloadName("😀".repeat(300));

    expect(Array.from(name)).toHaveLength(180);
    expect(name.isWellFormed()).toBe(true);
  });
});
