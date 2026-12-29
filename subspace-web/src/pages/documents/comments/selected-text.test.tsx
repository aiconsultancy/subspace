import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { sampleImages } from "@/mocks/fixtures/files.ts";
import { changeSelection, selectWords } from "@/test/select-words.ts";

import { renderMarkedText } from "./marked-text-test-render.tsx";
import { selectedText } from "./selected-text.ts";

const source = [
  "The **quick brown** fox takes `a lock` and [a link](https://example.com).",
  "",
  "A second paragraph\\\nin two lines &amp; more.",
  "",
  "- one item",
  "- another item",
  "",
  "| Fleet | Notes |",
  "| --- | --- |",
  "| North | first note |",
  "",
  "WEB-17 opens it.",
].join("\n");

/** Shows a document's text, with a mark that cuts words and code. */
async function show(markdown = source, marked = ["own fox takes a lo"]) {
  const { root, text } = await renderMarkedText(markdown, marked);

  return {
    root,
    /** The rendered text at the place that the selection gives. */
    read: () => {
      const selected = selectedText(root, document.getSelection());

      return selected?.text
        ? text.slice(selected.text.start, selected.text.end)
        : selected;
    },
  };
}

/** Without the space between blocks, which a page does not hold as text. */
const words = (text: string) => text.split(/\s+/u).join("");

describe("selectedText", () => {
  it("reads passages across highlighted code tokens and diff lines without controls or line numbers", async () => {
    const { root, read } = await show(
      '~~~~diff\n@@ -1 +1 @@\n-old\n+new\n~~~~\n\n~~~ts\nconst name = "test";\n~~~\n\nEnd of text.',
      ["old\n+new", 'name = "test"'],
    );

    selectWords(root, "old", "new");
    expect(read()).toBe("old\n+new");
    selectWords(root, "const", "test");
    expect(read()).toBe('const name = "test');
    selectWords(root, "End", "text.");
    expect(read()).toBe("End of text.");
  });

  it.each([
    ["part of a paragraph", "second", "paragraph"],
    ["bold text and what follows it", "quick", "takes"],
    ["from inside a mark into inline code", "wn fox", "lock"],
    ["from before a mark to inside it", "The", "own"],
    ["a link", "a link", "a link"],
    ["from a link into the next paragraph", "link", "second"],
    ["over a line break", "paragraph", "two"],
    ["a character written as an entity", "& more", "& more"],
    ["from a paragraph into a list", "more", "one"],
    ["over list items", "item", "another"],
    ["over table cells", "Notes", "North"],
  ])("reads %s", async (_, from, to) => {
    const { root, read } = await show();

    selectWords(root, from, to);

    const shown = String(document.getSelection());

    expect(shown).toContain(from);
    expect(words(String(read()))).toBe(words(shown));
  });

  it("takes a reference as a whole", async () => {
    const { root, read } = await show();

    selectWords(root, "-17", "opens");
    expect(read()).toBe("WEB-17 opens");
  });

  it("reads the same backwards", async () => {
    const { root, read } = await show();

    selectWords(root, "brown", "takes");
    changeSelection((selection) => {
      const { startContainer, startOffset, endContainer, endOffset } =
        selection.getRangeAt(0);

      selection.setBaseAndExtent(
        endContainer,
        endOffset,
        startContainer,
        startOffset,
      );
    });
    expect(read()).toBe("brown fox takes");
  });

  it("ends with the paragraph that three clicks select", async () => {
    const { root, read } = await show();

    selectWords(root, "The", "link");
    // It ends before the first character of what comes next.
    changeSelection((selection) => {
      selection.extend(screen.getByText(/^A second/u), 0);
    });
    expect(read()).toBe("The quick brown fox takes a lock and a link.\n");
  });

  it("goes as far as the document's text", async () => {
    const { root, read } = await show();

    changeSelection((selection) => {
      selection.setBaseAndExtent(
        screen.getByText("opens it", { exact: false }),
        0,
        screen.getByText("After it"),
        1,
      );
    });
    expect(root).toHaveTextContent(/opens it\.$/u);
    expect(read()).toBe(" opens it.");
  });

  it("is nothing without a selection that begins in the document", async () => {
    const { root, read } = await show();

    expect(read()).toBeNull();
    changeSelection((selection) => {
      selection.collapse(root, 0);
    });
    expect(read()).toBeNull();
    changeSelection((selection) => {
      selection.setBaseAndExtent(screen.getByText("Before it"), 0, root, 1);
    });
    expect(read()).toBeNull();
  });
});

describe("a selection with a picture", () => {
  const markdown = [
    "Before the image.",
    "",
    ...sampleImages().slice(0, 1),
    "",
    "Between the two.",
    "",
    "```mermaid",
    "graph TD; A-->B;",
    "```",
    "",
    "After the diagram.",
  ].join("\n");

  it.each([
    ["an image", "the image", "Between"],
    ["a diagram", "the two", "After"],
  ])("goes over %s", async (_, from, to) => {
    const { root, read } = await show(markdown, []);

    selectWords(root, from, to);
    expect(read()).toMatch(new RegExp(`^${from}[^]*${to}$`, "u"));
  });

  it.each([
    ["starts", "diagram…", "After"],
    ["ends", "Between", "Rendering"],
    ["is all", "Rendering", "diagram"],
  ])("has no place when it %s in a diagram", async (_, from, to) => {
    const { root, read } = await show(markdown, []);

    selectWords(root, from, to);
    expect(read()).toMatchObject({ text: null });
  });

  it("has no place when it ends with an image", async () => {
    const { read } = await show(markdown, []);
    const image = await screen.findByRole("img");

    changeSelection((selection) => {
      selection.setBaseAndExtent(screen.getByText(/^Before the/u), 0, image, 0);
    });
    expect(read()).toMatchObject({ text: null });
  });
});
