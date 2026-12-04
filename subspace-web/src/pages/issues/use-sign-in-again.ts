import { useRouter } from "@tanstack/react-router";
import { useCallback } from "react";

/** Sends the person to sign in, coming back here afterwards. */
export function useSignInAgain() {
  const router = useRouter();

  return useCallback(() => {
    void router.navigate({
      to: "/sign-in",
      search: { returnUrl: router.state.location.href },
    });
  }, [router]);
}
