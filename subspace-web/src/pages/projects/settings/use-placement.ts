import { useState } from "react";

import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { useProjectAssignment } from "@/integrations/projects/assignment.ts";
import { toApiError, unlessGone } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { Initiative } from "@/integrations/initiatives/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

function label(item: Initiative) {
  return [...item.path.map(({ name }) => name), item.name].join(" / ");
}

export function usePlacement(project: Project) {
  const query = useInitiatives({ fresh: true });
  const initiatives = unlessGone(query.data, query.error) ?? [];
  const write = useProjectAssignment(project.key);
  const [selected, setSelected] = useState("");
  const [version, setVersion] = useState<number | null>(null);
  const current = initiatives.find((item) => item.id === project.initiativeId);

  const missing = query.isPending ? "Loading…" : "Unavailable initiative";
  const fallback = project.initiativeId ? missing : "No initiative";

  const source = current ? label(current) : fallback;

  const choices = initiatives.filter(
    (item) =>
      item.id !== project.initiativeId &&
      !item.archived &&
      !item.ancestorArchived &&
      (item.status === "active" || item.status === "planned"),
  );

  const destination = choices.find((item) => item.id === selected);
  const detach = selected === "none" && project.initiativeId !== null;
  const action = detach ? "Detach project" : "Move project";

  const blocked =
    Object.keys(project.humanApprovalApprovers).length > 0 ||
    Object.keys(project.humanApprovalRules).length > 0;

  const unavailable = selected !== "" && !destination && !detach;

  const ready =
    (detach || destination !== undefined) &&
    !blocked &&
    query.isSuccess &&
    !write.isPending;

  function handleConfirm() {
    if (ready && version === project.version)
      write.mutate(
        { version, initiativeId: destination?.id ?? null },
        {
          onSuccess: () => {
            setSelected("");
          },
        },
      );
    setVersion(null);
  }

  return {
    source,
    action,
    selected,
    stale: version !== null && version !== project.version,
    confirming: ready && version === project.version,
    blocked,
    ready,
    unavailable,
    query,
    handleReview: () => {
      setVersion(project.version);
    },
    handleCancel: () => {
      setVersion(null);
    },
    handleConfirm,
    choices: choices.map((item) => ({ id: item.id, name: label(item) })),
    destination: destination ? label(destination) : null,
    error: write.error && writeProblem(toApiError(write.error), "project"),
    pending: write.isPending,
    saved: write.isSuccess,
    select: (value: string) => {
      write.reset();
      setVersion(null);
      setSelected(value);
    },
  };
}
