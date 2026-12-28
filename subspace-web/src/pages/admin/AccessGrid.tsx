import { panelFrameClass } from "@/components/patterns/classes.ts";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";

import { AccessPanel } from "./AccessPanel.tsx";
import { InitiativePicker } from "./InitiativePicker.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";

import type { AccessPageState } from "./use-access-page.ts";

export interface AccessGridProps {
  readonly page: AccessPageState;
}

/** The initiative tree beside the selected initiative's access. */
export function AccessGrid({ page }: AccessGridProps) {
  const { selected } = page;

  return (
    <div className="@container">
      <RefreshNotice failed={page.initiatives.isRefetchError} />
      <div className="grid grid-cols-1 items-start gap-6 @min-[640px]:grid-cols-[280px_minmax(0,1fr)]">
        <InitiativePicker
          tree={page.tree}
          selectedId={selected?.id ?? null}
          projectNames={page.projectNames}
          onSelect={page.handleSelect}
        />
        {selected === null ? (
          <section className={`${panelFrameClass} px-4 sm:px-5`}>
            <EmptyState heading="No initiatives" level={3}>
              Initiatives are created in Subspace Desktop.
            </EmptyState>
          </section>
        ) : (
          <AccessPanel page={page} initiative={selected} />
        )}
      </div>
    </div>
  );
}
