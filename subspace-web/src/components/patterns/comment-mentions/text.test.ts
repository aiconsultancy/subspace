import { describe, expect, it } from "vitest";

import {
  editMentionText,
  mentionAtBoundary,
  mentionMarkup,
  plainText,
  readMentionText,
  replaceMentionText,
} from "./text.ts";

const ada = "@[Ada Example](member:00000000-0000-4000-8000-000000000001)";
const kay = "@[Kay Example](member:00000000-0000-4000-8000-000000000002)";

describe("comment mentions", () => {
  it("keeps mentions through a line break and replacement elsewhere", () => {
    const model = readMentionText(`Start ${ada}\n${kay} end`);

    expect(model.text).toBe("Start @Ada Example\n@Kay Example end");
    expect(
      mentionMarkup(
        editMentionText(model, "Start @Ada Example\n@Kay Example later"),
      ),
    ).toBe(`Start ${ada}\n${kay} later`);
  });

  it("keeps only whole mentions in a clipboard selection", () => {
    const model = readMentionText(`${ada} and ${kay}`);
    const exported = mentionMarkup(model, 1, model.text.length);

    expect(exported).toBe(`Ada Example and ${kay}`);
    expect(readMentionText(exported).mentions).toHaveLength(1);
  });

  it("can replace a selection with a pasted mention and remove a mention at a boundary", () => {
    const model = readMentionText(ada);

    const pasted = replaceMentionText(
      model,
      model.text.length,
      model.text.length,
      readMentionText(`\n${kay}`),
    );

    const first = mentionAtBoundary(pasted, model.text.length, true);

    expect(mentionMarkup(pasted)).toBe(`${ada}\n${kay}`);
    expect(first).toMatchObject({ from: 0, to: model.text.length });
    expect(
      mentionMarkup(
        replaceMentionText(pasted, 0, model.text.length, plainText("")),
      ),
    ).toBe(`\n${kay}`);
  });
});
