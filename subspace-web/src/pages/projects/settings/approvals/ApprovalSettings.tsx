import { Callout } from "@/components/patterns/Callout.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";

import { HumanReviewers } from "./HumanReviewers.tsx";
import { ModelRows } from "./ModelRows.tsx";
import { builtIn, describeSelection } from "./policy.ts";
import { usePolicy } from "./use-policy.ts";

import type { Project } from "@/integrations/projects/types.ts";

export function ApprovalSettings({
  project,
  editable,
}: {
  readonly project: Project;
  readonly editable: boolean;
}) {
  const { value, id, latest, people, labels, state, actions } = usePolicy(
    project,
    editable,
  );

  return (
    <Panel title="Document approvals" headingLevel={2}>
      <FormField id="approval-type" label="Document type">
        <NativeSelect
          id="approval-type"
          disabled={state.dirty || state.pending}
          value={id}
          onChange={(event) => {
            actions.handleChoose(event.target.value);
          }}
        >
          {Array.from(labels, ([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </NativeSelect>
      </FormField>
      {state.truncated ? (
        <Callout tone="info">
          Only the first 2,000 types and existing requirements are shown.
        </Callout>
      ) : null}
      {state.unavailable || state.candidateError ? (
        <Callout tone="warning">
          {state.unavailable
            ? "The latest approval settings could not be verified."
            : "Approvers are unavailable. Existing assignments are kept."}
          <Button size="sm" variant="link" onClick={actions.handleRefresh}>
            Refresh settings
          </Button>
        </Callout>
      ) : null}
      {value && latest ? (
        <>
          <fieldset
            disabled={!state.canEdit}
            className="flex min-w-0 flex-col gap-3 text-sm"
          >
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={value.required}
                disabled={!state.active && !latest.required}
                onChange={(event) => {
                  actions.handleEdit({ required: event.target.checked });
                }}
              />
              Require human approval
            </label>
            {id === "design" ? (
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={value.frontend}
                  onChange={(event) => {
                    actions.handleEdit({ frontend: event.target.checked });
                  }}
                />
                Require frontend design approval
              </label>
            ) : null}
            {state.active ? null : (
              <p className="text-muted-foreground">
                Existing requirements can remain. Once removed, this type must
                be active before you can require it again.
              </p>
            )}
            {value.required || value.frontend ? (
              <HumanReviewers
                selection={value.reviewers}
                editable={state.canName}
                candidates={people}
                modes={project.humanApprovalRuleModes}
                onChange={(reviewers) => {
                  actions.handleEdit({ reviewers });
                }}
              />
            ) : null}
            {!value.required &&
            !value.frontend &&
            latest.reviewers.people.length > 0 ? (
              <p>Saving will remove the named approvers for this type.</p>
            ) : null}
            {builtIn(id) ? (
              <ModelRows
                key={id}
                rows={value.models}
                showActions={editable}
                onChange={(models) => {
                  actions.handleEdit({ models });
                }}
              />
            ) : (
              <p className="text-muted-foreground">
                Custom document types use the General model reviews.
              </p>
            )}
          </fieldset>
          {state.stale && !state.pending ? (
            <Callout tone="warning">
              This project changed. Current settings for this type are{" "}
              {describeSelection(latest, people)}.
              <Button
                size="sm"
                variant="outline"
                disabled={!state.canKeep}
                onClick={actions.handleKeepEdits}
              >
                Keep my edits
              </Button>
            </Callout>
          ) : null}
          {state.error ? <Callout tone="error">{state.error}</Callout> : null}
          {editable ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={!state.canSave}
                onClick={actions.handleSave}
              >
                Save approval settings
              </Button>
              {state.dirty ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={state.pending}
                  onClick={actions.handleDiscard}
                >
                  Discard approval edits
                </Button>
              ) : null}
              {state.saved ? <output>Approval settings saved.</output> : null}
            </div>
          ) : null}
        </>
      ) : null}
    </Panel>
  );
}
