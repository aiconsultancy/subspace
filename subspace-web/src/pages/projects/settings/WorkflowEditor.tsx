import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { inWorkOrder } from "@/pages/issues/workflow.ts";
import { toApiError, unlessGone } from "@/lib/api/errors.ts";
import { useWorkflow } from "@/integrations/issues/queries.ts";

import { WorkflowList } from "./WorkflowList.tsx";
import { WorkflowForm } from "./WorkflowForm.tsx";

import type { EditorProps } from "./workflow-edit.ts";
import type { WorkflowState } from "@/integrations/issues/types.ts";

/** Read the complete workflow afresh for each project version before allowing replacement. */
export function WorkflowEditor({
  project,
  editable,
  edit,
  write,
  onChange,
}: EditorProps) {
  const query = useWorkflow(project.key, 0);
  const records = unlessGone(query.data, query.error);

  if (!records)
    return query.error ? (
      <ProblemState
        what="workflow"
        error={toApiError(query.error)}
        onRetry={() => {
          void query.refetch();
        }}
      />
    ) : (
      <output>Loading states…</output>
    );
  const states = inWorkOrder(records);
  const busy = write.isPending || query.isFetching || query.isError;

  function open(state?: WorkflowState, remove = false) {
    write.reset();
    onChange({
      version: project.version,
      id: state?.id ?? null,
      type: state?.type ?? "started",
      name: state?.name ?? "",
      position: state
        ? states.filter((item) => item.type === state.type).indexOf(state)
        : 0,
      makeDefault: state?.isDefault ?? false,
      remove,
      replacement: "",
    });
  }

  return (
    <>
      <RefreshNotice failed={query.isRefetchError} />
      <WorkflowList
        states={states}
        busy={busy}
        visible={editable && !edit}
        open={open}
      />
      {edit && editable ? (
        <WorkflowForm
          edit={edit}
          onChange={onChange}
          project={project}
          write={write}
          states={states}
          busy={busy}
        />
      ) : null}
    </>
  );
}
