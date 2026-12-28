import { useMediaQuery } from "./use-media-query.ts";

/** Whether an issue's or a decision's page is one column, without room for its properties beside the text. */
export function useOneColumn() {
  return useMediaQuery("(max-width: 980px)");
}
