import {
  Link,
  useNavigate,
  useParams,
  useRouter,
  useSearch,
} from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { toast } from "sonner";

import { textLinkClass } from "@/components/patterns/classes.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { editableProjects } from "@/integrations/issues/access.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { readString } from "@/lib/search-params.ts";
import { NewIssueDrawer } from "@/pages/issues/components/editor/NewIssueDrawer.tsx";

interface NewIssueProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The project chosen in search, or empty. */
  readonly project: string;
  readonly restoreFocus: (event: Event) => void;
}

/**
 * The New issue drawer over whichever page the person is on, starting in the
 * project chosen in search, else the one the address names. It outlives the
 * page, so leaving the page closes it, and so does a change of access.
 */
export function NewIssue({
  open,
  onOpenChange,
  project,
  restoreFocus,
}: NewIssueProps) {
  const router = useRouter();
  const navigate = useNavigate();
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const { projectKey } = useParams({ strict: false });
  const search: Record<string, unknown> = useSearch({ strict: false });
  const created = useRef<string>(undefined);
  const [unopened, setUnopened] = useState<string | null>(null);

  // Not every page's route reads `project`, so it may be of any type here.
  const preselected = project || (projectKey ?? readString(search["project"]));

  const leave = () => {
    onOpenChange(false);
    setUnopened(null);
  };

  const handleLeave = useEffectEvent(leave);

  useOnAccessChange(leave);

  useEffect(
    () =>
      router.subscribe("onBeforeNavigate", ({ pathChanged }) => {
        if (pathChanged) handleLeave();
      }),
    [router],
  );

  // An unsaved draft can keep the person on the page, away from the issue.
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

  return (
    <NewIssueDrawer
      open={open}
      onOpenChange={onOpenChange}
      projects={editableProjects(identity, directory.data ?? [])}
      projectKey={preselected?.toUpperCase() ?? null}
      onCreated={(issueKey) => {
        created.current = issueKey;
      }}
      onCloseAutoFocus={(event) => {
        // Focus first, so that a question about a draft gives it back there.
        restoreFocus(event);

        const issueKey = created.current;

        if (issueKey === undefined) return;

        created.current = undefined;
        setUnopened(issueKey);
        void navigate({ to: "/issues/$issueKey", params: { issueKey } });
      }}
    />
  );
}
