import { useForm, useSelector } from "@tanstack/react-form";

import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";
import { Drawer } from "@/components/patterns/Drawer.tsx";
import { FormFooter } from "@/components/patterns/FormFooter.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useDecisionMakers } from "@/integrations/people/queries.ts";
import { localToday } from "@/pages/decisions/log-decision.ts";
import { useLogSubmit } from "@/pages/decisions/use-log-submit.ts";

import { LogDecisionFields } from "./LogDecisionFields.tsx";

import type { Project } from "@/integrations/projects/types.ts";
import type { LogDecisionOrigin } from "@/pages/decisions/use-log-submit.ts";
import type {
  LogDraft,
  LogEdit,
  LogField,
} from "@/pages/decisions/log-decision.ts";

export interface LogDecisionDrawerProps extends LogDecisionOrigin {
  /** Projects the person can log decisions in, by name. */
  readonly projects: readonly Project[];
  /** The log's project filter, preselected when it is one of them. */
  readonly initialProject: string | null;
}

const formId = "decision-log-form";

function defaults(
  projects: readonly Project[],
  initialProject: string | null,
  meId: string,
): LogDraft {
  const project =
    projects.find((item) => item.key === initialProject) ?? projects[0];

  return {
    projectId: project?.id ?? "",
    title: "",
    status: "accepted",
    decidedOn: localToday(),
    makerId: meId,
    decision: "",
    why: "",
    context: "",
    alternatives: "",
    implications: "",
    issues: [],
    supersedes: "",
    evidenceKind: "teamsMessage",
    evidenceReference: "",
    evidenceExcerpt: "",
  };
}

/**
 * The Log a decision drawer: what a person decided, with its evidence.
 * Closing with unsaved changes (Cancel, ×, Escape or leaving the page)
 * asks first. A logged decision opens its own page.
 */
export function LogDecisionDrawer({
  projects,
  initialProject,
  returnSearch,
  onClose,
}: LogDecisionDrawerProps) {
  const identity = useIdentity();
  const makers = useDecisionMakers(true);
  const me = { id: identity.me.userId, name: identity.me.displayName };

  const { submit, errors, setErrors, formError } = useLogSubmit(
    projects.map((project) => project.id),
    { returnSearch, onClose },
  );

  const form = useForm({
    defaultValues: defaults(projects, initialProject, me.id),
    onSubmit: async ({ value }) => submit(value),
  });

  const values = useSelector(form.store, (state) => state.values);
  const submitting = useSelector(form.store, (state) => state.isSubmitting);
  const changed = useSelector(form.store, (state) => !state.isDefaultValue);
  const project = projects.find((item) => item.id === values.projectId);

  const guard = useDiscardGuard({
    dirty: changed && !submitting,
    onClose,
  });

  const clear = (field: LogField | undefined) => {
    if (field === undefined || errors[field] === undefined) return;

    setErrors((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([name]) => name !== field),
      ),
    );
  };

  const edit: LogEdit = {
    text: (key, value, clears) => {
      form.setFieldValue(key, value);
      clear(clears);
    },
    status: (status) => {
      form.setFieldValue("status", status);
    },
    kind: (kind) => {
      form.setFieldValue("evidenceKind", kind);
      clear("evidenceKind");
    },
    issues: (issues) => {
      form.setFieldValue("issues", issues);
      clear("issues");
    },
  };

  return (
    <Drawer
      open
      size="lg"
      title="Log a decision"
      caption={project?.name ?? ""}
      onOpenChange={(open) => {
        if (!open) guard.handleClose();
      }}
      footer={
        <FormFooter
          formId={formId}
          guard={guard}
          question="Discard this decision?"
          submitLabel={submitting ? "Logging…" : "Log decision"}
          submitting={submitting}
        />
      }
    >
      <form
        id={formId}
        noValidate
        aria-busy={submitting}
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void form.handleSubmit();
        }}
      >
        <LogDecisionFields
          formError={formError}
          values={values}
          edit={edit}
          errors={errors}
          projects={projects}
          me={me}
          makers={makers.data ?? []}
          disabled={submitting}
        />
      </form>
    </Drawer>
  );
}
