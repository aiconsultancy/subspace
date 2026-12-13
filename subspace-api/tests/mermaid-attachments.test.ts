import { describe, expect, test } from "bun:test";
import { chatTypes, issueFileTypes, mermaid, validContent } from "../src/file-validation";

const content = Buffer.from("flowchart LR\n  Plan --> Review");

describe("Mermaid attachments", () => {
  test("are supported for projects and issues", () => {
    expect([...issueFileTypes]).toContain(mermaid);
    expect([...chatTypes]).not.toContain(mermaid);
    expect(validContent("design.mmd", mermaid, content)).toBe(true);
    expect(validContent("design.MERMAID", mermaid, content)).toBe(true);
  });

  test("require a matching extension and valid UTF-8", () => {
    expect(validContent("design.md", mermaid, content)).toBe(false);
    expect(validContent("design.mmd", "text/plain", content)).toBe(false);
    expect(validContent("design.mmd", mermaid, Buffer.from([0xff]))).toBe(false);
    expect(validContent("design.mmd", mermaid, Buffer.from([0x00]))).toBe(false);
  });
});
