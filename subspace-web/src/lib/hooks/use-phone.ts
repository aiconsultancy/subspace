import { useMediaQuery } from "./use-media-query.ts";

/** Whether the window is a phone's width: the menu is a drawer, and the bottom bar shows. */
export function usePhone() {
  return useMediaQuery("(max-width: 640px)");
}
