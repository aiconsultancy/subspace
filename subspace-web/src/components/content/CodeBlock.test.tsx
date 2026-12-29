import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { assert, describe, expect, it } from "vitest";

import { CodeBlock } from "./CodeBlock.tsx";
import { renderContent } from "./content-test-render.tsx";
import { Markdown } from "./Markdown.tsx";

const block = () => screen.getByRole("group", { name: "Code block" });

describe("CodeBlock", () => {
  it("wraps a four-tilde patch, toggles it and copies the original text without the gutter", async () => {
    const user = userEvent.setup();

    const patch = [
      "diff --git a/lib.ts b/lib.ts",
      "@@ -18 +18 @@",
      "-old",
      `+<button>PLAT-1 & ${"a".repeat(200)}</button>`,
      "",
    ].join("\n");

    const { container } = await renderContent(
      <Markdown source={`~~~~patch\n${patch}~~~~`} />,
    );

    expect(block().textContent).toBe(patch);
    expect(screen.queryByRole("button", { name: /PLAT-1/u })).toBeNull();
    await user.click(
      screen.getByRole("button", { name: "Wrap", pressed: true }),
    );
    expect(
      screen.getByRole("button", { name: "Wrap", pressed: false }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Copy" }));
    await expect(globalThis.navigator.clipboard.readText()).resolves.toBe(
      patch,
    );
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("copies a checkout diff without adding a missing final newline", async () => {
    const user = userEvent.setup();
    const source = "@@ -18 +18 @@\n-\told  \n+\tnew  ";
    await renderContent(<CodeBlock source={source} language="diff" />);
    await user.click(screen.getByRole("button", { name: "Copy" }));
    await expect(globalThis.navigator.clipboard.readText()).resolves.toBe(
      source,
    );
  });

  it.each([
    ["~~~~ts\nconst a = 1", "const a = 1"],
    ["~~~ts\nconst a = 1\n", "const a = 1\n"],
    ["Before.\r\n\r\n~~~ts\r\nconst a = 1\r\n~~~", "const a = 1\r\n"],
    ["~~~ts\nfoo\r\nbar\n~~~", "foo\r\nbar\n"],
    ["~~~~\n~~~\n~~~~", "~~~\n"],
    ["~~~\n\n~~~", "\n"],
    ["> ~~~\n> foo\n>\n> ~~~", "foo\n\n"],
    ["~~~diff\n@@ -1,2 +1,2 @@\n-a\n+b\n\n~~~", "@@ -1,2 +1,2 @@\n-a\n+b\n\n"],
    ["> ~~~ts\r\n> foo\n> bar\r\n> ~~~", "foo\nbar\r\n"],
    ["- ~~~ts\r\n  foo\n  bar\r  ~~~", "foo\nbar\r"],
    ["- ~~~diff\r\n  +line \t\r\n", "+line \t\r\n"],
    ["- > > ~~~\r\n  > > x\r\n  > >\r\n", "x\r\n\r\n"],
    [
      "- - \r\n\r\n    ~~~diff\r\n    @@ -1 +1 @@\r\n     \tcontext\r\n    ~~~",
      "@@ -1 +1 @@\r\n \tcontext\r\n",
    ],
    ["> ~~~ts\r\n> foo\n> bar\r\n", "foo\nbar\r\n"],
    ["> ~~~ts\r\n> foo\n> bar", "foo\nbar"],
    [
      "> ~~~diff\r\n> @@ -1,2 +1,2 @@\r\n> -old\r\n> +new\r\n>  \r\n",
      "@@ -1,2 +1,2 @@\r\n-old\r\n+new\r\n \r\n",
    ],
    ["> ~~~ts\r\n> foo\n>\r\n", "foo\n\r\n"],
    ["> ~~~ts\r\n> foo\n>\r\n>\r", "foo\n\r\n\r"],
    ["> ~~~ts\r\n>\r\n", "\r\n"],
    ["> ~~~ts\n> foo\r\n> ~~~\n>\n", "foo\r\n"],
    ["> > a\nb\n>\n> ~~~ts\r\n> first\r\n> second\r> ~~~", "first\r\nsecond\r"],
    [
      "- ~~~diff\n  @@ -1 +1,2 @@\n   \tbuild  \t\r\n  +next\n  ~~~",
      "@@ -1 +1,2 @@\n \tbuild  \t\r\n+next\n",
    ],
    [
      "> - ~~~diff\n>   @@ -1 +1,2 @@\n>    \tbuild  \t\r\n>   +next\n>   ~~~",
      "@@ -1 +1,2 @@\n \tbuild  \t\r\n+next\n",
    ],
  ])(
    "copies the original Markdown payload from %j",
    async (source, original) => {
      const user = userEvent.setup();
      await renderContent(<Markdown source={source} />);
      await user.click(screen.getByRole("button", { name: "Copy" }));
      await expect(globalThis.navigator.clipboard.readText()).resolves.toBe(
        original,
      );
    },
  );

  it("copies the endings of each occurrence of an identical fence", async () => {
    const user = userEvent.setup();
    await renderContent(
      <Markdown
        source={"> ~~~ts\r\n> foo\n> bar\r\n> ~~~\n\n~~~ts\nfoo\r\nbar\n~~~"}
      />,
    );
    const [quoted, plain] = screen.getAllByRole("button", { name: "Copy" });

    assert(quoted !== undefined);
    assert(plain !== undefined);

    await user.click(quoted);
    await expect(globalThis.navigator.clipboard.readText()).resolves.toBe(
      "foo\nbar\r\n",
    );
    await user.click(plain);
    await expect(globalThis.navigator.clipboard.readText()).resolves.toBe(
      "foo\r\nbar\n",
    );
  });

  it.each([
    ["- ~~~makefile\n  target:\n  \techo ok\n  ~~~", "target:\n\techo ok\n"],
    ["- List\n\n        \tx\n        \ty\n", "  \tx\n  \ty\n"],
  ])(
    "preserves literal tabs in displayed and copied code from %j",
    async (source, original) => {
      const user = userEvent.setup();
      await renderContent(<Markdown source={source} />);

      const code = block().firstElementChild;
      const selection = document.getSelection();

      assert(code);
      assert(selection);
      selection.selectAllChildren(code);
      expect(selection.toString()).toBe(original);
      selection.removeAllRanges();

      await user.click(screen.getByRole("button", { name: "Copy" }));
      await expect(globalThis.navigator.clipboard.readText()).resolves.toBe(
        original,
      );
    },
  );

  it("shows a combined Git diff as selectable plain text", async () => {
    const source =
      "diff --cc file\n@@@ -1,2 -1,2 +1,2 @@@\n- oldA\n -oldB\n +keptA\n+ keptB\n";

    await renderContent(<CodeBlock source={source} language="diff" />);

    expect(block().textContent).toBe(source);
    expect(block().querySelectorAll("*")).toHaveLength(1);
    expect(block().firstElementChild).toHaveAttribute("data-diff", "false");
  });

  it("shows all 800 lines of a fifty-file patch with their gutters", async () => {
    const file = `diff --git a/test b/test\n@@ -0,0 +1,14 @@\n${`+${"b".repeat(150)}\n`.repeat(14)}`;
    const source = file.repeat(50);
    await renderContent(<CodeBlock source={source} language="diff" />);
    expect(block().textContent).toBe(source);
    expect(block().querySelectorAll("[data-line]")).toHaveLength(700);
  });

  it("widens the diff gutter when a hunk reaches six-digit line numbers", async () => {
    const source = "@@ -99999,2 +99999,2 @@\n one\n-two\n+three\n";
    await renderContent(<CodeBlock source={source} language="diff" />);

    expect(block().querySelectorAll('[data-line="100000"]')).toHaveLength(2);
    expect(block().firstElementChild).toHaveAttribute("data-diff", "true");
    expect(block().firstElementChild).toHaveStyle("--diff-gutter-width: 6ch");
    expect(block().textContent).toBe(source);
  });

  it("shows a very large patch in full without a DOM node for every row", async () => {
    const source =
      "@@ -0,0 +1,26000 @@\n" + "+a very long line\n".repeat(26_000);

    await renderContent(<CodeBlock source={source} language="patch" />);
    expect(block().textContent).toBe(source);
    expect(block().querySelectorAll("*")).toHaveLength(1);
    expect(block().firstElementChild).toHaveAttribute("data-diff", "false");
  });
});
