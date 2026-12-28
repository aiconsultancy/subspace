import { renderMarkdown } from "./render-markdown.ts";

/** The words of a passage of Markdown, on one line and without its markup. */
export function quoteText(quote: string) {
  const template = document.createElement("template");

  // Sanitised by renderMarkdown; a template's content is inert.
  template.innerHTML = renderMarkdown(quote).html;

  const words = template.content.textContent.replaceAll(/\s+/gu, " ").trim();

  return words === "" ? quote.trim() : words;
}
