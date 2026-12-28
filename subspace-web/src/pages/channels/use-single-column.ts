import { useMediaQuery } from "@/lib/hooks/use-media-query.ts";

/** The opposite of the `split` variant in `app.css`. */
const query =
  "not (((min-width: 768px) and ((min-height: 481px) or (pointer: fine))) or (min-width: 900px))";

/** Whether the list and the open channel are separate screens. */
export function useSingleColumn() {
  return useMediaQuery(query);
}
