/**
 * Route guards, shared by the route files' `beforeLoad`. Each throws the
 * router's `redirect` when the person must go elsewhere.
 */
import { redirect } from "@tanstack/react-router";

import { identityQuery } from "@/integrations/identity/queries.ts";
import { isApiError } from "@/lib/api/errors.ts";
import { awaitingAccessSearch } from "@/lib/auth/return-url.ts";
import { readString } from "@/lib/search-params.ts";

import { NoAccessError } from "./errors.ts";

import type { ParsedLocation } from "@tanstack/react-router";
import type { RouterContext } from "@/routes/__root.tsx";

/** Reads `?returnUrl=`; the sign-in code keeps it only if it is an app path. */
export function validateReturnUrl(search: Readonly<Record<string, unknown>>) {
  const returnUrl = readString(search["returnUrl"]);

  return returnUrl === undefined ? {} : { returnUrl };
}

/** Signed in, or off to sign in and back to `returnUrl`. */
export async function requireSignIn(context: RouterContext, returnUrl: string) {
  await context.services.auth.initialise();

  if (!context.services.auth.isSignedIn())
    throw redirect({ to: "/sign-in", search: { returnUrl } });
}

/**
 * The identity, loaded once and then kept (refreshed by its query). A 401
 * sends the person to sign in; other errors go to the route's error page.
 */
export async function loadIdentity(context: RouterContext, returnUrl: string) {
  try {
    return await context.queryClient.query({
      ...identityQuery(context.services.api),
      staleTime: "static",
    });
  } catch (error) {
    if (isApiError(error, "unauthorised"))
      throw redirect({ to: "/sign-in", search: { returnUrl } });

    throw error;
  }
}

/** The shell: signed in, identity loaded, not waiting for access. */
export async function guardShell(
  context: RouterContext,
  location: ParsedLocation,
) {
  await requireSignIn(context, location.href);

  const identity = await loadIdentity(context, location.href);

  if (identity.waiting)
    throw redirect({
      to: "/awaiting-access",
      search: awaitingAccessSearch(location),
      replace: true,
    });
}

/** Admin pages: administrators only; others see "You can’t see this page". */
export async function guardAdmin(
  context: RouterContext,
  location: ParsedLocation,
) {
  const identity = await loadIdentity(context, location.href);

  if (!identity.me.isAdmin) throw new NoAccessError();
}
