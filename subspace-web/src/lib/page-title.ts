export const productName = "Subspace";

/** The browser tab title for a page: "Title · Subspace". */
export function pageTitle(title: string) {
  return `${title} · ${productName}`;
}

/** The `head` value that sets a page's tab title. */
export function titleHead(title: string) {
  return { meta: [{ title: pageTitle(title) }] };
}
