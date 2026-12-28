import { useEffect } from "react";

/** Chrome asks on entering too: content that loads under the pointer gets no more. */
const moments = ["dragenter", "dragover", "drop"] as const;

function refuse(event: DragEvent) {
  const { dataTransfer } = event;

  if (event.defaultPrevented || dataTransfer?.types.includes("Files") !== true)
    return;

  event.preventDefault();
  dataTransfer.dropEffect = "none";
}

/**
 * Refuses files dropped where nothing takes them. The browser would open such
 * a file in place of the app, and unsaved text would be lost.
 */
export function useStrayFiles() {
  useEffect(() => {
    for (const moment of moments) document.addEventListener(moment, refuse);

    return () => {
      for (const moment of moments)
        document.removeEventListener(moment, refuse);
    };
  }, []);
}
