import { Toaster } from "@/components/patterns/Toaster.tsx";

import { useStrayFiles } from "./use-stray-files.ts";

/** What every page has but its first paint can do without: toasts, and refusing stray files. */
export function AfterPaint() {
  useStrayFiles();

  return <Toaster />;
}
