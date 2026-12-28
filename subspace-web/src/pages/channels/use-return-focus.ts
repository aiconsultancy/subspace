import { useLocation } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

import { useMediaQuery } from "@/lib/hooks/use-media-query.ts";

import type { RefObject } from "react";

/**
 * On a phone, where the list is a screen of its own, going back to it puts
 * the focus on the row just left.
 */
export function useReturnFocus(list: RefObject<HTMLElement | null>) {
  const { pathname } = useLocation();
  const narrow = useMediaQuery("(max-width: 767px)");
  const open = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (pathname !== "/channels") {
      open.current =
        list.current?.querySelector<HTMLElement>('[aria-current="page"]') ??
        null;

      return;
    }

    if (!narrow) return;

    // After the shell, which moves the focus to the page on every new address.
    const frame = requestAnimationFrame(() => {
      open.current?.focus();
    });

    return () => {
      cancelAnimationFrame(frame);
    };
  }, [list, narrow, pathname]);
}
