/** The message in the row with this key, if the row is drawn in `area`. */
export const findMessage = (area: Element | null, key: string) =>
  [...(area?.querySelectorAll("li") ?? [])]
    .find(({ dataset }) => dataset["row"] === key)
    ?.querySelector("article");
