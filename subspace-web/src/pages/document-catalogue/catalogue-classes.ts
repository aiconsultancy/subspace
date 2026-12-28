/** The bordered list that documents show in, and a row that is one link. */
export const catalogueListClass =
  "divide-y divide-line overflow-hidden rounded-lg border border-line bg-card";

export const catalogueRowClass =
  "flex flex-col gap-1 px-4 py-3 no-underline hover:bg-pane hover:no-underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring";

/** How far each level of the tree is indented: less on a phone, so that a title keeps its room. */
const indents = [
  "pl-1.5 sm:pl-2.5",
  "pl-5 sm:pl-8.5",
  "pl-8.5 sm:pl-14.5",
  "pl-12 sm:pl-20.5",
  "pl-15.5 sm:pl-26.5",
];

export const indentOf = (level: number) => indents[level - 1];
