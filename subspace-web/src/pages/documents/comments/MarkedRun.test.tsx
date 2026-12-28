import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { renderMarkedText } from "./marked-text-test-render.tsx";

/** What is marked for the thread at `index`, part by part. */
function covered(root: HTMLElement, index = 0) {
  return [...root.querySelectorAll<HTMLElement>("mark")]
    .filter((part) =>
      part.dataset["threads"]?.split(" ").includes(`thread-${String(index)}`),
    )
    .map((part) => part.textContent);
}

describe("the marks in a document's text", () => {
  it.each([
    [
      "part of a paragraph",
      "The fleet sails at dawn.",
      "sails at",
      ["sails at"],
    ],
    [
      "bold text, code and what is between",
      "The **quick** `brown fox` runs.",
      "ick brown",
      ["ick", " ", "brown"],
    ],
    [
      "two paragraphs",
      "One here.\n\nTwo there.",
      "here.\nTwo",
      ["here.", "Two"],
    ],
    [
      "items of a list",
      "- one item\n- another\n- a third",
      "item\nanother\na",
      ["item", "another", "a"],
    ],
    [
      "a link and what is before it",
      "See [the plan](https://example.com) now.",
      "See the",
      ["See ", "the"],
    ],
    [
      "a reference",
      "Now WEB-17 opens it.",
      "WEB-17 opens",
      ["WEB-17", " opens"],
    ],
  ])("cover %s", async (_, markdown, words, expected) => {
    const { root, text } = await renderMarkedText(markdown, [words]);

    expect(text).toContain(words);
    expect(covered(root)).toStrictEqual(expected);
    // One button for the whole mark, which adds nothing to the text.
    expect(root.querySelectorAll("button")).toHaveLength(1);
    expect(root.querySelector("button")).toHaveAccessibleName(words);
    expect(root.querySelector("button")).toBeEmptyDOMElement();
  });

  it("show each of the threads where they overlap", async () => {
    const { root } = await renderMarkedText("The fleet sails at dawn.", [
      "fleet sails",
      "sails at",
    ]);

    expect(covered(root, 0)).toStrictEqual(["fleet ", "sails"]);
    expect(covered(root, 1)).toStrictEqual(["sails", " at"]);
    expect(root).toHaveTextContent("The fleet sails at dawn.");
  });

  it("put no button in a link", async () => {
    const { root } = await renderMarkedText(
      "See [the plan](https://example.com) now.",
      ["plan"],
    );

    expect(covered(root)).toStrictEqual(["plan"]);
    expect(root.querySelector("a button")).toBeNull();
    expect(root.querySelector("button")).toHaveAccessibleName("plan");
    await expect(axe(root)).resolves.toHaveNoViolations();
  });
});
