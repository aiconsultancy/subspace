import { Callout } from "@/components/patterns/Callout.tsx";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";

import { usePlacement } from "./use-placement.ts";

import type { Project } from "@/integrations/projects/types.ts";

export function PlacementSettings({ project }: { readonly project: Project }) {
  const move = usePlacement(project);
  const { query, source, action, destination } = move;

  return (
    <Panel title={`Project initiative · ${source}`} headingLevel={2}>
      {move.blocked ? (
        <p className="text-sm">
          Clear named approvers in Document approvals before moving or detaching
          this project.
        </p>
      ) : (
        <>
          <RefreshNotice failed={query.isRefetchError} />
          {query.isError ? (
            <Button
              className="self-start"
              size="sm"
              variant="outline"
              onClick={() => {
                void query.refetch();
              }}
            >
              Reload initiatives
            </Button>
          ) : null}
          <div className="flex flex-wrap items-end gap-3">
            <FormField id="destination" label="Destination" className="grow">
              <NativeSelect
                id="destination"
                value={move.selected}
                disabled={!query.isSuccess || move.pending}
                onChange={(event) => {
                  move.select(event.target.value);
                }}
              >
                <option value="">Choose an initiative</option>
                {move.unavailable ? (
                  <option value={move.selected} disabled>
                    Unavailable — choose another
                  </option>
                ) : null}
                {move.choices.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
                {!query.isPending && project.initiativeId ? (
                  <option value="none">No initiative</option>
                ) : null}
              </NativeSelect>
            </FormField>
            <Button
              size="sm"
              disabled={!move.ready}
              onClick={move.handleReview}
            >
              {action}
            </Button>
          </div>
          <p className="text-sm text-muted-foreground">
            Repository links stay with the project. Inherited access and fleet
            checkout can change.
          </p>
          {move.error ? <Callout tone="error">{move.error}</Callout> : null}
          {move.stale ? (
            <Callout tone="warning">
              The project changed. Review its current initiative before
              confirming.
            </Callout>
          ) : null}
          {move.saved ? <output>Project initiative updated.</output> : null}
          <ConfirmDialog
            open={move.confirming}
            question={
              destination
                ? `Move ${project.key} to ${destination}?`
                : `Detach ${project.key} from ${source}?`
            }
            description={
              destination
                ? "People and fleets with access through an initiative can gain or lose access. Check repository checkout settings after the move."
                : "In scoped access mode, only administrators can read a detached project. Direct project roles stop granting access until the project joins an initiative."
            }
            cancel="Cancel"
            confirm={action}
            onCancel={move.handleCancel}
            onConfirm={move.handleConfirm}
          />
        </>
      )}
    </Panel>
  );
}
