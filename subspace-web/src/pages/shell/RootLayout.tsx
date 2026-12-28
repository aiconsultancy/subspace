import { HeadContent, Outlet, useRouter } from "@tanstack/react-router";
import { Suspense, lazy, useEffect } from "react";

import { useServices } from "@/app/services-context.ts";

/* It loads after the first paint; it is not in the entry bundle. */
const AfterPaint = lazy(async () => {
  const module = await import("./AfterPaint.tsx");

  return { default: module.AfterPaint };
});

/**
 * The frame around every page: head tags, the matched route and the toast
 * host. When the API ends the session (a 401), it goes to the sign-in page
 * and comes back here after signing in.
 */
export function RootLayout() {
  const { auth } = useServices();
  const router = useRouter();

  useEffect(
    () =>
      auth.onExpired(() => {
        const returnUrl = router.state.location.href;

        void router.navigate({ to: "/sign-in", search: { returnUrl } });
      }),
    [auth, router],
  );

  return (
    <>
      <HeadContent />
      <Outlet />
      <Suspense fallback={null}>
        <AfterPaint />
      </Suspense>
    </>
  );
}
