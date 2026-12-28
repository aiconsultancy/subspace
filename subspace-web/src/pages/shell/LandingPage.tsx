import { Navigate } from "@tanstack/react-router";

import { automaticLandingState } from "@/app/landing-state.ts";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { toApiError } from "@/lib/api/errors.ts";
import { NeedsYouPage } from "@/pages/needs-you/NeedsYouPage.tsx";

import { projectRoute, useLandingProjects } from "./use-landing-projects.ts";

/** The signed-in root: Needs you, or project landing for direct contributors. */
export function LandingPage() {
  const landing = useLandingProjects();

  switch (landing.status) {
    case "waiting": {
      return null;
    }

    case "mine": {
      return <Navigate to="/issues/mine" replace />;
    }

    case "needsYou": {
      return <NeedsYouPage />;
    }

    case "project": {
      return (
        <Navigate
          to={projectRoute}
          params={{ projectKey: landing.key }}
          state={automaticLandingState}
          replace
        />
      );
    }

    case "loading": {
      return (
        <>
          <PageHeader title="Projects" width="narrow" />
          <Skeleton variant="rows" count={2} label="Checking project access" />
        </>
      );
    }

    case "failed": {
      return (
        <>
          <PageHeader title="Projects" width="narrow" />
          <ProblemState
            error={toApiError(landing.error)}
            what="project list"
            onRetry={() => {
              void landing.retry();
            }}
          />
        </>
      );
    }

    case "choose": {
      return (
        <>
          <PageHeader title="Choose a project" width="narrow" />
          <RefreshNotice failed={landing.refreshFailed} />
          <ul className="flex flex-col gap-2" aria-busy={landing.checking}>
            {landing.projects.map((project) => (
              <li key={project.id}>
                <Button
                  variant="outline"
                  type="button"
                  disabled={landing.checking}
                  className="h-auto min-h-11 w-full justify-between px-4 text-left whitespace-normal"
                  onClick={() => {
                    void landing.choose(project);
                  }}
                >
                  {project.name}{" "}
                  <span className="font-mono text-xs text-muted-foreground">
                    {project.key}
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        </>
      );
    }
  }
}
