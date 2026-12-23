import { useId, useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";
import { useProjectMemberChange } from "@/integrations/admin/mutations.ts";
import { useProjectRoster } from "@/integrations/admin/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { writeProblem } from "@/lib/api/messages.ts";
import { toApiError } from "@/lib/api/errors.ts";

interface ProjectAccessEditorProps {
  readonly initialProjectId?: string;
  readonly personId: string;
  readonly onSaved: (message: string) => void;
}

/** Change one person's direct role on a project using its current roster version. */
export function ProjectAccessEditor({
  initialProjectId = "",
  personId,
  onSaved,
}: ProjectAccessEditorProps) {
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const [projectId, setProjectId] = useState(initialProjectId);
  const [problem, setProblem] = useState<string | null>(null);
  const roster = useProjectRoster(projectId);
  const change = useProjectMemberChange();
  const projectInput = useId();
  const roleInput = useId();

  if (!identity.me.features.includes("projectMembershipRoles")) return null;

  const projects = directory.data ?? [];
  const selectedProject = projects.find(({ id }) => id === projectId);
  const canAssign = selectedProject?.access?.canManageMembers === true;

  const current =
    roster.data?.members.find((member) => member.userId === personId)?.role ??
    "";

  function setRole(value: string) {
    const role = value === "viewer" || value === "contributor" ? value : null;

    if (
      !roster.data ||
      change.isPending ||
      (role && !canAssign) ||
      (role ?? "") === current
    )
      return;

    setProblem(null);
    change.mutate(
      { projectId, userId: personId, version: roster.data.version, role },
      {
        onSuccess: () => {
          const project = selectedProject?.name ?? "the project";

          onSaved(
            role
              ? `Project access updated for ${project}.`
              : `Direct access removed from ${project}.`,
          );
        },
        onError: (error) => {
          setProblem(writeProblem(toApiError(error), "change project access"));
        },
      },
    );
  }

  return (
    <section
      aria-label="Project access"
      className="flex flex-col gap-3 border-t border-line pt-4"
    >
      <h3 className="font-semibold">Project access</h3>
      <p className="text-muted-foreground">
        In scoped mode, a direct project role replaces the role from its
        initiative.
      </p>
      <label htmlFor={projectInput} className="flex min-w-0 flex-col gap-1">
        Project
        <NativeSelect
          id={projectInput}
          value={projectId}
          disabled={change.isPending}
          onChange={(event) => {
            setProjectId(event.currentTarget.value);
            setProblem(null);
          }}
        >
          <option value="">Choose a project</option>
          {projects.map(({ id, key, name, access }) => (
            <option key={id} value={id}>
              {name} ({key}){access?.canManageMembers ? "" : " — removal only"}
            </option>
          ))}
        </NativeSelect>
      </label>
      {projectId !== "" && roster.data ? (
        <label htmlFor={roleInput} className="flex min-w-0 flex-col gap-1">
          Direct project role
          <NativeSelect
            id={roleInput}
            value={current}
            disabled={
              change.isPending ||
              roster.isFetching ||
              (!canAssign && current === "")
            }
            onChange={(event) => {
              setRole(event.currentTarget.value);
            }}
          >
            <option value="">Use initiative access</option>
            {canAssign || current === "viewer" ? (
              <option value="viewer">Viewer</option>
            ) : null}
            {canAssign || current === "contributor" ? (
              <option value="contributor">Contributor</option>
            ) : null}
          </NativeSelect>
        </label>
      ) : null}
      {projectId !== "" && !roster.data && roster.isError ? (
        <div>
          <p role="alert">Couldn’t load project access.</p>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              void roster.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {projectId !== "" && !roster.data && !roster.isError ? (
        <output className="text-muted-foreground">
          Reading project access…
        </output>
      ) : null}
      {problem === null ? null : (
        <p role="alert" className="text-destructive">
          {problem}
        </p>
      )}
    </section>
  );
}
