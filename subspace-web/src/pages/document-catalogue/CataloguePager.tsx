import { Button } from "@/components/ui/button.tsx";

import type { CataloguePage } from "./use-catalogue-page.ts";

/** Steps through a list of documents one page at a time. */
export function CataloguePager({ page }: { readonly page: CataloguePage }) {
  const { paged, goToPage } = page;
  const next = page.data?.nextCursor;

  if (!paged && !next) return null;

  return (
    <nav
      aria-label="Document pages"
      className="flex flex-wrap items-center justify-end gap-2"
    >
      {paged ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            goToPage();
          }}
        >
          First page
        </Button>
      ) : null}
      {page.previousCursor === undefined ? null : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            goToPage(page.previousCursor ?? undefined);
          }}
        >
          Previous page
        </Button>
      )}
      {next ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            goToPage(next);
          }}
        >
          Next page
        </Button>
      ) : null}
    </nav>
  );
}
