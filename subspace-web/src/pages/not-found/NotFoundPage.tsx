import { Link } from "@tanstack/react-router";

import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { buttonVariants } from "@/components/ui/button.tsx";
import { homePath } from "@/lib/auth/return-url.ts";

/** An address inside the shell that matches no page. */
export function NotFoundPage() {
  return (
    <>
      <PageHeader title="Page not found" width="narrow" />
      <EmptyState
        framed
        icon="compass"
        heading="This page does not exist"
        actions={
          <Link to={homePath} className={buttonVariants({ size: "sm" })}>
            Go to My issues
          </Link>
        }
      >
        Check the address, or start again from your issues.
      </EmptyState>
    </>
  );
}
