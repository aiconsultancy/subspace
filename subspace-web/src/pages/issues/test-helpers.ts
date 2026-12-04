/** Queries the issue pages' tests share. */
import { screen } from "@testing-library/react";

/** How long a first page load may take when the whole suite runs at once. */
const firstLoadMs = 4000;

/** Waits for text that appears once the page's first data has loaded. */
export async function loaded(text: string) {
  return screen.findByText(text, {}, { timeout: firstLoadMs });
}

/** The keys of the issue rows on screen, in order. */
export function rowKeys() {
  return screen
    .getAllByRole("link")
    .flatMap(
      (link) =>
        /^\/issues\/(?<key>[A-Z]+-\d+)$/u.exec(link.getAttribute("href") ?? "")
          ?.groups?.["key"] ?? [],
    );
}

/** The groups' names, in order, without their counts. */
export function groupNames() {
  return screen
    .getAllByText((_content, element) => element?.tagName === "SUMMARY")
    .map((summary) => summary.textContent.replace(/\d+$/u, ""));
}

/** The page header's Edit button (comments have their own Edit buttons). */
export function headerEdit() {
  const [first] = screen.getAllByRole("button", { name: "Edit" });

  if (!first) throw new Error("No Edit button");

  return first;
}
