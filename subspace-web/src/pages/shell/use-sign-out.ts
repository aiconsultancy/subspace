import { useRouter } from "@tanstack/react-router";
import { useCallback } from "react";

import { useServices } from "@/app/services-context.ts";

/**
 * Signs out, forgets the cached data (queries and the access resets), and goes to the sign-in page. With
 * `returnHere`, signing in again comes back to this page.
 */
export function useSignOut() {
  const { accessResets, auth, live, queryClient } = useServices();
  const router = useRouter();

  return useCallback(
    async (returnHere = true) => {
      const returnUrl = router.state.location.href;

      live.stop();
      await auth.signOut();
      queryClient.clear();
      accessResets.run();
      await router.navigate(
        returnHere
          ? { to: "/sign-in", search: { returnUrl } }
          : { to: "/sign-in" },
      );
    },
    [accessResets, auth, live, queryClient, router],
  );
}
