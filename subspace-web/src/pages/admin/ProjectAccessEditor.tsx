import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";
import {
  useProjectMemberChange,
  useProjectMemberSaving,
} from "@/integrations/admin/mutations.ts";
import { useProjectRoster } from "@/integrations/admin/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { writeProblem } from "@/lib/api/messages.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { RoleSelect } from "./RoleSelect.tsx";

import type { RolePanel } from "./RoleSelect.tsx";

interface ProjectAccessEditorProps {
  readonly initialProjectId?: string;
  readonly personId: string;
  readonly personName: string;
  readonly panel: RolePanel;
}

/** Change one person's direct role on a project using its current roster version. */
export function ProjectAccessEditor({
  initialProjectId = "",
  personId,
  personName,
  panel,
}: ProjectAccessEditorProps) {
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const [projectId, setProjectId] = useState(initialProjectId);
  const openId = useRef(initialProjectId);
  const roster = useProjectRoster(projectId);
  const change = useProjectMemberChange();
  const saving = useProjectMemberSaving(projectId, personId);
  const projectInput = useId();
  const roleInput = useId();

  if (!identity.me.features.includes("projectMembershipRoles")) return null;

  const projects = directory.data ?? [];
  const selectedProject = projects.find(({ id }) => id === projectId);
  const canAssign = selectedProject?.access?.canManageMembers === true;

  const current =
    roster.data?.members.find((member) => member.userId === personId)?.role ??
    "";

  const project = selectedProject?.name ?? "the project";

  async function setRole(
    version: number,
    role: "viewer" | "contributor" | null,
  ) {
    try {
      await change.mutateAsync({ projectId, userId: personId, version, role });
      panel.onSaved(
        role
          ? `Project access updated for ${project}.`
          : `Direct access removed from ${project}.`,
      );

      return null;
    } catch (error) {
      return toApiError(error);
    }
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
            openId.current = event.currentTarget.value;
            setProjectId(event.currentTarget.value);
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
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={roleInput}>Direct project role</label>
          <RoleSelect
            key={projectId}
            id={roleInput}
            subject={`${personName}’s direct role in ${project}`}
            value={current}
            disabled={saving}
            options={[
              { value: "", label: "Use initiative access" },
              { value: "viewer", label: "Viewer", withheld: !canAssign },
              {
                value: "contributor",
                label: "Contributor",
                withheld: !canAssign,
              },
            ]}
            stale={roster.isRefetchError}
            onSave={async (role) =>
              setRole(roster.data.version, role === "" ? null : role)
            }
            explain={(error) =>
              error.kind === "versionConflict"
                ? "Someone else changed this project’s access while you were working. Check it and try again."
                : writeProblem(error, "project")
            }
            panel={{
              ...panel,
              isOpen: () => openId.current === projectId && panel.isOpen(),
            }}
          />
        </div>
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
    </section>
  );
}
