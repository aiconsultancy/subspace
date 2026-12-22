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
  const policy = usePolicy(project, editable);
  const { value, id, latest } = policy;

  return (
    <Panel title="Document approvals" headingLevel={2}>
      <FormField id="approval-type" label="Document type">
        <NativeSelect
          id="approval-type"
          disabled={policy.dirty || policy.pending}
          value={id}
          onChange={(event) => {
            policy.choose(event.target.value);
          }}
        >
          {Array.from(policy.labels, ([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </NativeSelect>
      </FormField>
      {policy.truncated ? (
        <Callout tone="info">
          Only the first 2,000 types and existing requirements are shown.
        </Callout>
      ) : null}
      {policy.unavailable || policy.candidateError ? (
        <Callout tone="warning">
          {policy.unavailable
            ? "The latest approval settings could not be verified."
            : "Approvers are unavailable. Existing assignments are kept."}
          <Button size="sm" variant="link" onClick={policy.handleRefresh}>
            Refresh settings
          </Button>
        </Callout>
      ) : null}
      {value && latest ? (
        <>
          <fieldset
            disabled={!policy.canEdit}
            className="flex min-w-0 flex-col gap-3 text-sm"
          >
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={value.required}
                disabled={!policy.active && !latest.required}
                onChange={(event) => {
                  policy.edit({ required: event.target.checked });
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
                    policy.edit({ frontend: event.target.checked });
                  }}
                />
                Require frontend design approval
              </label>
            ) : null}
            {policy.active ? null : (
              <p className="text-muted-foreground">
                Existing requirements can remain. Once removed, this type must
                be active before you can require it again.
              </p>
            )}
            {value.required || value.frontend ? (
              <HumanReviewers
                selection={value.reviewers}
                editable={policy.canName}
                candidates={policy.people}
                modes={project.humanApprovalRuleModes}
                onChange={(reviewers) => {
                  policy.edit({ reviewers });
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
                rows={value.models}
                editable={editable}
                onChange={(models) => {
                  policy.edit({ models });
                }}
              />
            ) : (
              <p className="text-muted-foreground">
                Custom document types use the General model reviews.
              </p>
            )}
          </fieldset>
          {policy.stale && !policy.pending ? (
            <Callout tone="warning">
              This project changed. Current settings for this type are{" "}
              {describeSelection(latest, policy.people)}.
              <Button
                size="sm"
                variant="outline"
                disabled={!policy.canEdit}
                onClick={policy.handleKeepEdits}
              >
                Keep my edits
              </Button>
            </Callout>
          ) : null}
          {policy.error ? <Callout tone="error">{policy.error}</Callout> : null}
          {editable ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={!policy.canSave}
                onClick={policy.handleSave}
              >
                Save approval settings
              </Button>
              {policy.dirty ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={policy.pending}
                  onClick={policy.handleDiscard}
                >
                  Discard approval edits
                </Button>
              ) : null}
              {policy.saved ? <output>Approval settings saved.</output> : null}
            </div>
          ) : null}
        </>
      ) : null}
    </Panel>
  );
}
