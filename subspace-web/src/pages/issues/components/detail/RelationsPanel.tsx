import { useRelations } from "@/integrations/issues/queries.ts";
import { flatRow } from "@/integrations/issues/tree.ts";
import { IssueRow } from "@/pages/issues/components/list/IssueRow.tsx";

import { Panel } from "@/components/patterns/Panel.tsx";

import type { RelationKind } from "@/integrations/issues/types.ts";

const kinds: readonly {
  readonly kind: RelationKind;
  readonly label: string;
}[] = [
  { kind: "blockedBy", label: "Blocked by" },
  { kind: "blocks", label: "Blocks" },
  { kind: "relatedTo", label: "Related to" },
  { kind: "duplicateOf", label: "Duplicate of" },
  { kind: "duplicatedBy", label: "Duplicated by" },
];

/** The issue's relations by kind, from the relations endpoint. */
export function RelationsPanel({ issueKey }: { readonly issueKey: string }) {
  const relations = useRelations(issueKey, true);
  const items = relations.data?.items ?? [];

  if (items.length === 0) return null;

  return (
    <Panel title="Relations">
      {kinds.flatMap(({ kind, label }) => {
        const rows = items.filter((item) => item.kind === kind);

        return rows.length === 0
          ? []
          : [
              <div key={kind} className="flex flex-col">
                <h4 className="border-t border-line pt-2 pb-1 text-xs font-semibold text-muted-foreground">
                  {label}
                </h4>
                {rows.map((relation) => (
                  <IssueRow
                    key={`${kind}:${relation.id}`}
                    row={flatRow(relation)}
                    showDate={false}
                  />
                ))}
              </div>,
            ];
      })}
      {relations.data?.more === true ? (
        <p className="text-xs text-muted-foreground">
          More relations are open in Subspace Desktop.
        </p>
      ) : null}
    </Panel>
  );
}
