import { useEffect, useLayoutEffect, useRef } from "react";

/** How far from the end, in pixels, still counts as there. */
const nearEnd = 16;

/**
 * Keeps an area that scrolls at its end for as long as the reader is there.
 * `toEnd` takes the reader there with what comes next, and `goTo` to one of
 * the things in it.
 */
export function useFollowEnd() {
  const region = useRef<HTMLElement>(null);
  const follows = useRef(true);

  useEffect(() => {
    const area = region.current;

    if (area === null) return;

    const onScroll = () => {
      follows.current =
        area.scrollHeight - area.scrollTop - area.clientHeight <= nearEnd;
    };

    area.addEventListener("scroll", onScroll, { passive: true });

    return () => {
      area.removeEventListener("scroll", onScroll);
    };
  }, []);

  // After every render, since anything in the area can have grown.
  useLayoutEffect(() => {
    const area = region.current;

    if (follows.current && area !== null) area.scrollTop = area.scrollHeight;
  });

  const toEnd = () => {
    follows.current = true;
  };

  const goTo = (item: HTMLElement) => {
    const area = region.current;

    if (area === null) return;

    follows.current = false;
    area.scrollTop =
      item.offsetTop - Math.max(0, area.clientHeight - item.offsetHeight) / 2;
    item.focus({ preventScroll: true });
  };

  return { region, toEnd, goTo };
}
