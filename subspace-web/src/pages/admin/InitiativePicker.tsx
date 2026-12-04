import { cn } from "cn";

import type { AdminInitiative } from "@/integrations/admin/api.ts";
import type { InitiativeNode } from "@/integrations/admin/roster.ts";

export interface InitiativePickerProps {
  readonly tree: readonly InitiativeNode<AdminInitiative>[];
  readonly selectedId: string | null;
  /** "Platform API, Legacy importer", or "" when it has none. */
  readonly projectNames: (initiativeId: string) => string;
  readonly onSelect: (initiativeId: string) => void;
}

/** Initiatives as cards, sub-initiatives nested under their parent. */
export function InitiativePicker({
  tree,
  selectedId,
  projectNames,
  onSelect,
}: InitiativePickerProps) {
  function branch(nodes: readonly InitiativeNode<AdminInitiative>[]) {
    return nodes.map(({ initiative, children }) => {
      const selected = initiative.id === selectedId;

      return (
        <li key={initiative.id}>
          <button
            type="button"
            aria-pressed={selected}
            className={cn(
              "flex w-full flex-col items-start gap-0.5 rounded-lg border bg-background px-3.5 py-3 text-left hover:border-primary/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring dark:bg-card",
              selected
                ? "border-primary ring-1 ring-primary ring-inset"
                : "border-line",
            )}
            onClick={() => {
              onSelect(initiative.id);
            }}
          >
            <b className="text-strong">{initiative.name}</b>
            <small className="text-xs text-muted-foreground">
              {projectNames(initiative.id) || "No projects yet"}
            </small>
          </button>
          {children.length > 0 ? (
            <ul
              aria-label={`Sub-initiatives of ${initiative.name}`}
              className="mt-2 flex flex-col gap-2 pl-5"
            >
              {branch(children)}
            </ul>
          ) : null}
        </li>
      );
    });
  }

  return (
    <ul aria-label="Initiatives" className="flex flex-col gap-2">
      {branch(tree)}
    </ul>
  );
}
