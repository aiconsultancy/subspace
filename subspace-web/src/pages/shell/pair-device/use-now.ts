import { useEffect, useState } from "react";

/** The time now, once a second while mounted. */
export function useNow() {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const timer = globalThis.setInterval(() => {
      setNow(Date.now());
    }, 1000);

    return () => {
      globalThis.clearInterval(timer);
    };
  }, []);

  return now;
}
