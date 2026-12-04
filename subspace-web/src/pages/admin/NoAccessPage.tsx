import { Link } from "@tanstack/react-router";

import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { buttonVariants } from "@/components/ui/button.tsx";
import { homePath } from "@/lib/auth/return-url.ts";

/** An admin page opened by someone who is not an administrator. */
export function NoAccessPage() {
  return (
    <>
      <PageHeader title="Administration" width="narrow" />
      <EmptyState
        framed
        icon="lock"
        heading="You can’t see this page"
        actions={
          <Link
            to={homePath}
            className={buttonVariants({ size: "sm", variant: "outline" })}
          >
            Go to My issues
          </Link>
        }
      >
        Only Subspace administrators manage people and initiative access.
        Administrators are set outside this app.
      </EmptyState>
    </>
  );
}
