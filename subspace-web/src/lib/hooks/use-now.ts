import { useEffect, useState } from "react";

/** The time now, once a second while mounted and `running`. */
export function useNow(running = true) {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!running) return;

    const tick = () => {
      setNow(Date.now());
    };

    tick();

    const timer = globalThis.setInterval(tick, 1000);

    return () => {
      globalThis.clearInterval(timer);
    };
  }, [running]);

  return now;
}
