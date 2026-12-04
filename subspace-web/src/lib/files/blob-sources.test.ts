import { describe, expect, it } from "vitest";

import {
  dataUrl,
  downloadBlob,
  leadingBytes,
  pdfBlob,
  readTextPreview,
  retype,
  saveBlob,
} from "./blob-sources.ts";

describe("blob sources", () => {
  it("reads the first bytes", async () => {
    const bytes = await leadingBytes(new Blob(["%PDF-1.7 rest"]));

    expect(Array.from(bytes)).toStrictEqual(
      Array.from(new TextEncoder().encode("%PDF-")),
    );
  });

  it("types PDF bytes as a PDF, and refuses bytes that are not one", async () => {
    const pdf = await pdfBlob(new Blob(["%PDF-1.4"], { type: "text/html" }));

    expect(pdf?.type).toBe("application/pdf");
    await expect(
      pdfBlob(new Blob(["<html>"], { type: "application/pdf" })),
    ).resolves.toBeNull();
  });

  it("types downloads so they never open as a page", () => {
    expect(
      downloadBlob(new Blob(["<svg/>"], { type: "image/svg+xml" })).type,
    ).toBe("application/octet-stream");
  });

  it("re-types only when needed", () => {
    const blob = new Blob(["x"], { type: "image/png" });

    expect(retype(blob, "image/png")).toBe(blob);
    expect(retype(blob, "image/gif").type).toBe("image/gif");
  });

  it("makes data URLs, as SVG must show", async () => {
    await expect(dataUrl(new Blob(["<svg/>"]), "image/svg+xml")).resolves.toBe(
      `data:image/svg+xml;base64,${btoa("<svg/>")}`,
    );
  });

  it("makes data URLs of large files in slices", async () => {
    const bytes = new Uint8Array(70_000).map((_, index) => index % 251);
    const url = await dataUrl(new Blob([bytes]), "image/png");

    const decoded = Uint8Array.from(
      atob(url.slice(url.indexOf(",") + 1)),
      (character) => character.charCodeAt(0),
    );

    expect(Array.from(decoded)).toStrictEqual(Array.from(bytes));
  });

  it("reads text up to the limit and says when it was cut", async () => {
    await expect(readTextPreview(new Blob(["héllo"]))).resolves.toStrictEqual({
      text: "héllo",
      truncated: false,
    });
    await expect(
      readTextPreview(new Blob(["abcdef"]), 3),
    ).resolves.toStrictEqual({
      text: "abc",
      truncated: true,
    });
  });

  it("replaces a character cut in half", async () => {
    const { text } = await readTextPreview(new Blob(["é"]), 1);

    expect(text).toBe("�");
  });

  it("saves through a temporary download link typed as a download", () => {
    const created: Blob[] = [];
    const clicked: (EventTarget | null)[] = [];

    const onClick = (event: Event) => {
      event.preventDefault();
      clicked.push(event.target);
    };

    document.addEventListener("click", onClick);
    saveBlob(new Blob(["x"], { type: "text/html" }), "plan.pdf", {
      createUrl: (blob) => {
        created.push(blob);

        return "blob:test/1";
      },
      revokeUrl: () => undefined,
    });

    expect(clicked[0]).toHaveAttribute("href", "blob:test/1");
    expect(clicked[0]).toHaveAttribute("download", "plan.pdf");
    expect(clicked[0]).toHaveAttribute("rel", "noopener");
    expect(created[0]?.type).toBe("application/octet-stream");
    expect(document.querySelector("a")).toBeNull();

    document.removeEventListener("click", onClick);
  });
});
