import { Link, useLocation } from "@tanstack/react-router";
import { useEffect } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { roleNames } from "@/integrations/identity/identity.ts";

import type { Project } from "@/integrations/projects/types.ts";

const sources: Record<NonNullable<Project["access"]>["source"], string> = {
  direct: "Direct project grant",
  inherited: "Inherited from an initiative",
  organisation: "Organisation access",
  organisationAdmin: "Organisation administrator",
  fleet: "Fleet access",
};

interface Props {
  readonly editable: boolean;
  readonly project: Project;
  readonly sections: readonly { id: string; label: string }[];
}

export function SettingsNavigation({ editable, project, sections }: Props) {
  const { access } = project;
  const hash = useLocation({ select: (location) => location.hash });

  // The target may mount after the router tries to scroll on a direct visit.
  const target = sections.find(({ id }) => id === hash)?.id;

  useEffect(() => {
    if (!target) return;
    const element = document.querySelector(`#${target}`);

    if (element && "scrollIntoView" in element)
      element.scrollIntoView({ block: "start" });
  }, [target]);

  return (
    <div className="flex flex-col gap-2 text-sm">
      {access ? (
        <p className="text-muted-foreground">
          <span className="font-medium text-strong">Your access</span>
          {" · "}
          {access.role ? `${roleNames[access.role]} · ` : null}
          {sources[access.source]}
        </p>
      ) : null}
      <nav
        aria-label="Project settings sections"
        className="flex flex-wrap gap-x-4 gap-y-2"
      >
        {sections.map(({ id, label }) => (
          <Link
            key={id}
            to="/projects/$projectKey/settings"
            params={{ projectKey: project.key }}
            hash={id}
            className="font-medium underline underline-offset-4"
          >
            {label}
          </Link>
        ))}
      </nav>
      {!editable && !project.archived ? (
        <Callout tone="info">
          You can read these settings. Only the project lead with edit access or
          an administrator can change them.
        </Callout>
      ) : null}
    </div>
  );
}
