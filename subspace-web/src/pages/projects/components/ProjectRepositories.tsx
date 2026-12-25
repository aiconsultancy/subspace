import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { Panel } from "@/components/patterns/Panel.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";
import { initiativeRepositoriesQuery } from "@/integrations/initiatives/repositories.ts";
import {
  projectRepositoriesQuery,
  setProjectRepositories,
} from "@/integrations/projects/repositories.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

const repositoryLimit = 50;

interface ProjectRepositoriesProps {
  readonly initiativeId: string;
  readonly projectKey: string;
  readonly editable: boolean;
}

/** Select which of the initiative's GitHub repositories this project uses. */
export function ProjectRepositories({
  initiativeId,
  projectKey,
  editable,
}: ProjectRepositoriesProps) {
  const { api } = useServices();
  const client = useQueryClient();
  const catalogue = useQuery(initiativeRepositoriesQuery(api, initiativeId));
  const projectQuery = projectRepositoriesQuery(api, projectKey);
  const project = useQuery(projectQuery);

  const [draft, setDraft] = useState<{
    version: number;
    names: string[];
  } | null>(null);

  const current = project.data?.items.map(({ repository }) => repository) ?? [];
  const selected = draft?.names ?? current;

  const options = [
    ...new Set([
      ...(catalogue.data?.items.map(({ repository }) => repository) ?? []),
      ...current,
    ]),
  ].toSorted();

  const write = useMutation({
    mutationFn: async (change: { version: number; names: string[] }) =>
      setProjectRepositories(api, projectKey, change.version, change.names),
    onSuccess: (result) => {
      client.setQueryData(projectQuery.queryKey, result);
      setDraft(null);
      void client.invalidateQueries({ queryKey: ["projects"] });
    },
    onError: () => {
      void client.invalidateQueries({ queryKey: projectQuery.queryKey });
    },
  });

  const error = write.error && toApiError(write.error);

  const loaded = catalogue.data !== undefined && project.data !== undefined;
  const failed = catalogue.isError || project.isError;
  const reading = catalogue.isFetching || project.isFetching;

  const stale =
    draft !== null &&
    loaded &&
    (project.data.version !== draft.version ||
      draft.names.some((name) => !options.includes(name)));

  const canSave =
    draft !== null &&
    loaded &&
    !failed &&
    !reading &&
    !stale &&
    !write.isPending &&
    selected.length <= repositoryLimit;

  return (
    <Panel title="GitHub repositories" className="mt-4">
      <RefreshNotice failed={failed && loaded} />
      <output className="text-sm text-muted-foreground empty:hidden">
        {failed && !loaded ? "Repository choices did not load." : null}
      </output>
      {failed ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="self-start"
          disabled={reading}
          onClick={() => {
            void catalogue.refetch();
            void project.refetch();
          }}
        >
          Retry
        </Button>
      ) : null}
      {loaded && options.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          This initiative has no repositories.
        </p>
      ) : null}
      <ul className="space-y-1">
        {(editable ? options : current).map((name) => (
          <li key={name} className="text-sm">
            {editable ? (
              <label className="flex min-h-7 items-center gap-2">
                <input
                  type="checkbox"
                  checked={selected.includes(name)}
                  disabled={
                    write.isPending ||
                    !loaded ||
                    (selected.length >= repositoryLimit &&
                      !selected.includes(name))
                  }
                  onChange={(event) => {
                    if (project.data === undefined) return;

                    const names = event.target.checked
                      ? [...selected, name]
                      : selected.filter((item) => item !== name);

                    const unchanged =
                      names.length === current.length &&
                      current.every((item) => names.includes(item));

                    setDraft(
                      unchanged
                        ? null
                        : {
                            version: draft?.version ?? project.data.version,
                            names,
                          },
                    );
                  }}
                />
                {name}
              </label>
            ) : (
              name
            )}
          </li>
        ))}
      </ul>
      {editable && selected.length >= repositoryLimit ? (
        <output className="text-sm text-muted-foreground">
          You can link up to {repositoryLimit} repositories. Clear a selection
          to choose another.
        </output>
      ) : null}
      {editable && options.length > 0 ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          disabled={!canSave}
          onClick={() => {
            if (canSave) write.mutate(draft);
          }}
        >
          Save repositories
        </Button>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm">
          {writeProblem(error, "save repositories")}
        </p>
      ) : null}
      {stale ? (
        <output className="text-sm">
          Repository choices changed while you were editing.
        </output>
      ) : null}
      {stale ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          onClick={() => {
            setDraft(null);
            write.reset();
          }}
        >
          Discard draft and load current selection
        </Button>
      ) : null}
    </Panel>
  );
}
