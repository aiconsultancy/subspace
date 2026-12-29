import { redirect } from "@tanstack/react-router";

import { loadIdentity, requireSignIn } from "@/app/guards.ts";
import { isApiError } from "@/lib/api/errors.ts";
import { safeReturnUrl } from "@/lib/auth/return-url.ts";

import type { RouterContext } from "@/routes/__root.tsx";

/** Leave the waiting page when the signed-in person already has access. */
export async function guardAwaitingAccess(
  context: RouterContext,
  search: { readonly returnUrl?: string },
) {
  const target = safeReturnUrl(search.returnUrl);

  await requireSignIn(context, target);

  let waiting: boolean;

  try {
    ({ waiting } = await loadIdentity(context, target));
  } catch (error) {
    if (isApiError(error))
      throw redirect({ to: "/problem", search, replace: true });

    throw error;
  }

  if (!waiting) throw redirect({ href: target, replace: true });
}
