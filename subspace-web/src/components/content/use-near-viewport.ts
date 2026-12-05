import { useEffect, useState } from "react";

import type { RefObject } from "react";

/** How close to the viewport a thumbnail starts loading. */
const NEAR_MARGIN = "200px";

/**
 * True once the element comes within 200px of the viewport, and from then
 * on. Without `IntersectionObserver` (as in tests) it stays false, so
 * nothing loads that the page did not ask for.
 */
export function useNearViewport(
  element: RefObject<Element | null>,
  enabled: boolean,
) {
  const [near, setNear] = useState(false);

  useEffect(() => {
    const target = element.current;

    if (!enabled || near || target === null) return;

    if (!("IntersectionObserver" in globalThis)) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: NEAR_MARGIN },
    );

    observer.observe(target);

    return () => {
      observer.disconnect();
    };
  }, [element, enabled, near]);

  return near;
}
