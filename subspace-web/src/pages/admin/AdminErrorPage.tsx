import { NoAccessError } from "@/app/errors.ts";
import { RouteErrorPage } from "@/pages/problem/RouteErrorPage.tsx";
import { NoAccessPage } from "@/pages/shell/NoAccessPage.tsx";

import type { ErrorComponentProps } from "@tanstack/react-router";

/** The admin routes' error page: "no access" for non-administrators. */
export function AdminErrorPage(props: ErrorComponentProps) {
  if (props.error instanceof NoAccessError)
    return (
      <NoAccessPage title="Administration">
        Only Subspace administrators manage people and initiative access.
        Administrators are set outside this app.
      </NoAccessPage>
    );

  return <RouteErrorPage error={props.error} reset={props.reset} />;
}
