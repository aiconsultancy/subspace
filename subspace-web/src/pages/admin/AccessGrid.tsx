import { Link } from "@tanstack/react-router";

import { panelFrameClass } from "@/components/patterns/classes.ts";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { Button } from "@/components/ui/button.tsx";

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

  const createAction = page.canCreateInitiative ? (
    <Button asChild size="sm">
      <Link to="/initiatives" search={{ create: true }}>
        New initiative
      </Link>
    </Button>
  ) : null;

  // Two columns from 901 px, as long as a phone's notch leaves them the room
  // that a window of that width has beside the menu.
  return (
    <div className="@container">
      <RefreshNotice failed={page.initiatives.isRefetchError} />
      <div className="grid grid-cols-1 items-start gap-6 min-[901px]:@min-[590px]:grid-cols-[280px_minmax(0,1fr)]">
        <InitiativePicker
          tree={page.tree}
          selectedId={selected?.id ?? null}
          projectNames={page.projectNames}
          onSelect={page.handleSelect}
        />
        {selected === null ? (
          <section className={`${panelFrameClass} px-4 sm:px-5`}>
            <EmptyState
              heading={
                page.missingInitiative
                  ? "Initiative unavailable"
                  : "No initiatives"
              }
              level={3}
              actions={
                page.missingInitiative ? (
                  <Button
                    size="sm"
                    disabled={page.initiatives.isFetching}
                    onClick={() => {
                      void page.initiatives.refetch();
                    }}
                  >
                    Refresh initiatives
                  </Button>
                ) : (
                  createAction
                )
              }
            />
          </section>
        ) : (
          <AccessPanel page={page} initiative={selected} />
        )}
      </div>
    </div>
  );
}
