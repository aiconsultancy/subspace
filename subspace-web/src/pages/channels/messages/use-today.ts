import { useEffect, useState } from "react";

function startOfToday() {
  const now = new Date();

  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** The day it is, also once midnight has passed on an open page. */
export function useToday() {
  const [today, setToday] = useState(startOfToday);

  useEffect(() => {
    const midnight = new Date(today);

    midnight.setDate(today.getDate() + 1);

    // A second late, for a timer can be a little early.
    const timer = setTimeout(
      () => {
        setToday(startOfToday());
      },
      midnight.getTime() - Date.now() + 1000,
    );

    return () => {
      clearTimeout(timer);
    };
  }, [today]);

  return today;
}
