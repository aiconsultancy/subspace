import { describe, expect, it } from "vitest";

import {
  DOCX_TYPE,
  XLSX_TYPE,
  baseContentType,
  fileBadge,
  fileCategory,
  fileExtension,
  fileSummary,
  fileTypeLabel,
  formatFileSize,
  hasPdfSignature,
  hasZipSignature,
  isGenericType,
  isImageType,
  isIssueFileUrl,
  isSvgType,
  officeFormat,
} from "./file-kind.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("fileExtension", () => {
  it("reads a short extension in lower case", () => {
    expect(fileExtension("Plan.PDF")).toBe("pdf");
    expect(fileExtension(" notes.md ")).toBe("md");
    expect(fileExtension("archive.tar.gz")).toBe("gz");
  });

  it("finds none without a proper one", () => {
    expect(fileExtension("README")).toBe("");
    expect(fileExtension("notes.")).toBe("");
    expect(fileExtension("archive.tar-old")).toBe("");
    expect(fileExtension("name.abcdefghijk")).toBe("");
  });
});

describe("baseContentType", () => {
  it("drops parameters and case", () => {
    expect(baseContentType("Text/Plain; charset=utf-8")).toBe("text/plain");
  });

  it("reads older JPEG names as image/jpeg", () => {
    expect(baseContentType("image/jpg")).toBe("image/jpeg");
    expect(baseContentType("IMAGE/PJPEG")).toBe("image/jpeg");
  });

  it("gives an empty string for nothing", () => {
    expect(baseContentType(null)).toBe("");
    expect(baseContentType(undefined)).toBe("");
  });
});

describe("type checks", () => {
  it("knows generic types", () => {
    expect(isGenericType(null)).toBe(true);
    expect(isGenericType("application/octet-stream; x=1")).toBe(true);
    expect(isGenericType("text/plain")).toBe(false);
  });

  it("knows image types, SVG among them", () => {
    expect(isImageType("image/png")).toBe(true);
    expect(isImageType("image/jpg")).toBe(true);
    expect(isImageType("image/tiff")).toBe(false);
    expect(isSvgType("image/svg+xml; charset=utf-8")).toBe(true);
    expect(isSvgType("image/png")).toBe(false);
  });
});

describe("fileCategory", () => {
  it.each([
    ["image/webp", "x.bin", "image"],
    ["application/pdf", "x", "pdf"],
    ["text/markdown", "x.txt", "markdown"],
    [DOCX_TYPE, "x", "word"],
    [XLSX_TYPE, "x", "spreadsheet"],
    ["application/vnd.ms-powerpoint", "x", "slides"],
  ])("goes by a specific type first: %s", (type, name, category) => {
    expect(fileCategory(type, name)).toBe(category);
  });

  it.each([
    ["text/plain", "notes.md", "markdown"],
    ["text/plain", "notes.txt", "text"],
    ["application/json", "data.json", "text"],
    ["text/csv", "a.csv", "text"],
  ])("treats %s as text, or Markdown by name (%s)", (type, name, category) => {
    expect(fileCategory(type, name)).toBe(category);
  });

  it("calls an unknown specific type other, whatever the name says", () => {
    expect(fileCategory("application/zip", "shot.png")).toBe("other");
  });

  it.each([
    [null, "shot.PNG", "image"],
    ["application/octet-stream", "plan.pdf", "pdf"],
    [null, "main.tf", "text"],
    [null, "data.csv", "text"],
    [null, "old.xls", "spreadsheet"],
    [null, "tool.exe", "other"],
    [null, "README", "other"],
  ])(
    "uses the extension only for a missing or generic type: %s %s",
    (type, name, category) => {
      expect(fileCategory(type, name)).toBe(category);
    },
  );
});

describe("officeFormat", () => {
  it("previews only OOXML Word and Excel", () => {
    expect(officeFormat(DOCX_TYPE, "x")).toBe("docx");
    expect(officeFormat(XLSX_TYPE, "x")).toBe("xlsx");
    expect(officeFormat("application/msword", "x.docx")).toBeNull();
    expect(officeFormat("application/vnd.ms-excel", "x.xls")).toBeNull();
  });

  it("reads the extension only for a missing or generic type", () => {
    expect(officeFormat(null, "report.DOCX")).toBe("docx");
    expect(officeFormat("application/octet-stream", "sheet.xlsx")).toBe("xlsx");
    expect(officeFormat(null, "slides.pptx")).toBeNull();
    expect(officeFormat("text/plain", "sheet.xlsx")).toBeNull();
  });
});

describe("signatures", () => {
  it("knows a PDF by its first bytes", () => {
    expect(hasPdfSignature(bytes("%PDF-1.7\n"))).toBe(true);
    expect(hasPdfSignature(bytes("%PDF"))).toBe(false);
    expect(hasPdfSignature(bytes("<html>"))).toBe(false);
    expect(hasPdfSignature(new Uint8Array())).toBe(false);
  });

  it("knows a zip package by its first bytes", () => {
    expect(hasZipSignature(Uint8Array.of(80, 75, 3, 4, 20))).toBe(true);
    expect(hasZipSignature(Uint8Array.of(80, 75, 5, 6))).toBe(false);
  });
});

describe("labels", () => {
  it.each([
    ["image", "shot.png", "PNG image"],
    ["image", "photo.jpg", "JPEG image"],
    ["image", "photo", "Image"],
    ["word", "a.docx", "Word document"],
    ["spreadsheet", "a.xlsx", "Excel workbook"],
    ["slides", "a.pptx", "PowerPoint presentation"],
    ["other", "a.bin", "File"],
  ] as const)("names %s %s as %s", (category, name, label) => {
    expect(fileTypeLabel(category, name)).toBe(label);
  });

  it("badges by extension, else by category", () => {
    expect(fileBadge("plan.pdf")).toBe("PDF");
    expect(fileBadge("main.tfvars")).toBe("TFVAR");
    expect(fileBadge("photo", "image/png")).toBe("IMG");
    expect(fileBadge("notes", "text/markdown")).toBe("MD");
    expect(fileBadge("thing")).toBe("FILE");
  });

  it("formats sizes", () => {
    expect(formatFileSize(0)).toBe("0 bytes");
    expect(formatFileSize(1023)).toBe("1023 bytes");
    expect(formatFileSize(1024)).toBe("1 KB");
    expect(formatFileSize(80 * 1024 + 300)).toBe("80 KB");
    expect(formatFileSize(2.4 * 1024 * 1024)).toBe("2.4 MB");
  });

  it("summarises a file", () => {
    expect(fileSummary("image/png", "shot.png", 80 * 1024)).toBe(
      "PNG image · 80 KB",
    );
    expect(fileSummary(null, "plan.pdf", null)).toBe("PDF");
  });
});

describe("isIssueFileUrl", () => {
  it.each([
    "/api/v1/issues/attachments/abc_D-9",
    "/api/v1/issues/media/00000000-0000-4000-8000-000000000000",
  ])("accepts %s", (url) => {
    expect(isIssueFileUrl(url)).toBe(true);
  });

  it.each([
    null,
    "https://example.com/api/v1/issues/media/a",
    "/api/v1/issues/media/a/../b",
    "/api/v1/issues/media/a?x=1",
    "/api/v1/issues/other/a",
    "/api/v1/issues/media/",
  ])("refuses %s", (url) => {
    expect(isIssueFileUrl(url)).toBe(false);
  });
});
