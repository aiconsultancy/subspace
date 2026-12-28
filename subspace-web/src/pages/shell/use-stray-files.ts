import { useEffect } from "react";

import { carriesFiles, refuseStrayFiles } from "@/lib/files/stray-files.ts";

const moments = ["dragenter", "dragover", "dragleave", "drop"] as const;

/** A frame keeps a drop to itself, so files that are dragged go past it. */
function passFrames(event: DragEvent) {
  // Leaving one element for another, not the window.
  if (event.type === "dragleave" && event.relatedTarget !== null) return;

  const over = event.type === "dragenter" || event.type === "dragover";

  for (const frame of document.querySelectorAll("iframe"))
    frame.style.pointerEvents =
      over && carriesFiles(event.dataTransfer) ? "none" : "";
}

/** Refuses files dropped where nothing in the app takes them. */
export function useStrayFiles() {
  useEffect(() => {
    const allow = refuseStrayFiles(document);

    for (const moment of moments) document.addEventListener(moment, passFrames);

    return () => {
      allow();

      for (const moment of moments)
        document.removeEventListener(moment, passFrames);
    };
  }, []);
}
