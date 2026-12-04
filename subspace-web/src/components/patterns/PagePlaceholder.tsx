import { EmptyState } from "./EmptyState.tsx";
import { PageHeader } from "./PageHeader.tsx";

import type { ReactNode } from "react";

interface PagePlaceholderProps {
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}

/** A page that has its route and title but not its content yet. */
export function PagePlaceholder({
  title,
  description,
  children,
}: PagePlaceholderProps) {
  return (
    <>
      <PageHeader title={title} description={description} />
      <EmptyState framed icon="compass" heading="Coming soon">
        This page is not built yet.
      </EmptyState>
      {children}
    </>
  );
}
