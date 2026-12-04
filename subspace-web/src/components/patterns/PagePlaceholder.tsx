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
    <section aria-labelledby="page-title" className="flex flex-col gap-2">
      <h1 id="page-title" className="text-heading font-semibold">
        {title}
      </h1>
      <p className="text-muted-foreground">{description}</p>
      {children}
    </section>
  );
}
