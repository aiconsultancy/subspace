import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { textLinkClass } from "@/components/patterns/classes.ts";

import { OpenNewIssue } from "./OpenNewIssue.tsx";
import { useOnLeave } from "./use-on-leave.ts";

import type { Identity } from "@/integrations/identity/identity.ts";

interface NewIssueProps {
  readonly identity: Identity;
  /** The project search names, or empty; null while there is no drawer. */
  readonly project: string | null;
  /** Runs once the drawer has closed, so that it can go. */
  readonly onClosed: () => void;
}

/**
 * New issue over whichever page the person is on. The drawer is there only
 * while it shows, as it reads what its fields offer. The notice of an issue
 * that did not open stays until the person leaves the page.
 */
export function NewIssue({ identity, project, onClosed }: NewIssueProps) {
  const [unopened, setUnopened] = useState<string | null>(null);

  useOnLeave(() => {
    setUnopened(null);
  });

  useEffect(() => {
    if (unopened === null) return;

    const notice = toast.success(
      <>
        Created{" "}
        <Link
          to="/issues/$issueKey"
          params={{ issueKey: unopened }}
          className={textLinkClass}
        >
          {unopened}
        </Link>
      </>,
      { duration: Infinity, closeButton: true },
    );

    return () => {
      toast.dismiss(notice);
    };
  }, [unopened]);

  return project === null ? null : (
    <OpenNewIssue
      identity={identity}
      project={project}
      onClosed={onClosed}
      onUnopened={setUnopened}
    />
  );
}
