import { useRouter } from "@tanstack/react-router";
import { useCallback } from "react";

import { useServices } from "@/app/services-context.ts";

/**
 * Signs out, which forgets the cached data (see `services.ts`), and goes to the sign-in page. With
 * `returnHere`, signing in again comes back to this page.
 */
export function useSignOut() {
  const { auth } = useServices();
  const router = useRouter();

  return useCallback(
    async (returnHere = true) => {
      const returnUrl = router.state.location.href;

      await auth.signOut();
      await router.navigate(
        returnHere
          ? { to: "/sign-in", search: { returnUrl } }
          : { to: "/sign-in" },
      );
    },
    [auth, router],
  );
}
