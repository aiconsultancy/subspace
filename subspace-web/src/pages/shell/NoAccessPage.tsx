import { Link } from "@tanstack/react-router";

import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { buttonVariants } from "@/components/ui/button.tsx";
import { homePath } from "@/lib/auth/return-url.ts";

import type { ReactNode } from "react";

export interface NoAccessPageProps {
  /** The page's own title. */
  readonly title: string;
  /** Who can see it, and who decides that. */
  readonly children: ReactNode;
}

/** A page opened by someone whose role does not include it. */
export function NoAccessPage({ title, children }: NoAccessPageProps) {
  return (
    <>
      <PageHeader title={title} width="narrow" />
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
        {children}
      </EmptyState>
    </>
  );
}
