import { useEffect } from "react";

import { refuseStrayFiles } from "@/lib/files/stray-files.ts";

/** Refuses files dropped where nothing in the app takes them. */
export function useStrayFiles() {
  useEffect(() => refuseStrayFiles(document), []);
}
