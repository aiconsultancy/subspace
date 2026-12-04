import { Skeleton } from "@/components/patterns/Skeleton.tsx";

import { StandalonePage } from "./StandalonePage.tsx";

/**
 * What shows while Subspace starts and the sign-in settings or the
 * person's account are still loading (only when that takes more than a
 * moment), instead of an empty page.
 */
export function OpeningPage() {
  return (
    <StandalonePage>
      <Skeleton label="Opening Subspace" count={4} />
    </StandalonePage>
  );
}
