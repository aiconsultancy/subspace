import { NoAccessError } from "@/app/errors.ts";
import { RouteErrorPage } from "@/pages/problem/RouteErrorPage.tsx";

import { NoAccessPage } from "./NoAccessPage.tsx";

import type { ErrorComponentProps } from "@tanstack/react-router";

/** The admin routes' error page: "no access" for non-administrators. */
export function AdminErrorPage(props: ErrorComponentProps) {
  if (props.error instanceof NoAccessError) return <NoAccessPage />;

  return <RouteErrorPage error={props.error} reset={props.reset} />;
}
