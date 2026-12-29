import { RemoveRepositoryDialog } from "./RemoveRepositoryDialog.tsx";
import { RepositoryRow } from "./RepositoryRow.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";
import { useInitiativeSetting } from "@/pages/projects/initiative-settings/initiative-draft-context.ts";
import { useInitiativeFleetSettings } from "./use-initiative-fleet-settings.ts";
import { useRepositoryUsage } from "./use-repository-usage.ts";

const repositoryPattern = /^[a-z\d-]{1,39}\/[a-z\d_.-]{1,100}$/u;

/** Fleet assignments and checkout policy for the selected initiative. */
export function InitiativeFleetSettings({
  initiative,
}: {
  readonly initiative: InitiativeDetail;
}) {
  const {
    fleets,
    catalogue,
    catalogueVersion,
    draft,
    direct,
    selected,
    repository,
    busy,
    name,
    setName,
    write,
    selectFleet,
    stale,
    reviewFleetDraft,
    errorText,
  } = useInitiativeFleetSettings(initiative);

  const usage = useRepositoryUsage(
    initiative.id,
    Boolean(catalogue.data?.items.length),
  );

  const [removal, setRemoval] = useInitiativeSetting("repositoryRemoval");

  const cannotRemove =
    busy || usage.failed || usage.checking || catalogue.isError;

  return (
    <Panel title="Fleets and repositories">
      <fieldset className="space-y-2" disabled={busy}>
        <legend className="text-sm font-medium">Assigned fleets</legend>
        <p className="text-xs text-muted-foreground">
          The first selected fleet receives work that needs one primary fleet.
          With no direct assignment, this initiative inherits its nearest
          ancestor’s fleets.
        </p>
        {fleets.data?.length === 0 ? (
          <p className="text-sm">No fleets are available.</p>
        ) : null}
        {fleets.data?.map((fleet) => (
          <label
            key={fleet.id}
            className="flex min-h-7 items-center gap-2 text-sm"
          >
            <input
              type="checkbox"
              checked={selected.includes(fleet.id)}
              onChange={(event) => {
                selectFleet(fleet.id, event.target.checked);
              }}
            />
            {fleet.name}
            {selected[0] === fleet.id ? " (primary)" : ""}
          </label>
        ))}
        {draft ? (
          <div className="space-y-1 text-sm">
            <p>
              Saving replaces the current fleet assignment with your selection.
            </p>
            {direct.length === 0 ? (
              <p>There are no directly assigned fleets.</p>
            ) : (
              <ol
                aria-label="Currently assigned fleets"
                className="list-decimal pl-5"
              >
                {direct.map((id) => (
                  <li key={id}>
                    {fleets.data?.find((fleet) => fleet.id === id)?.name ??
                      "Unavailable fleet"}
                  </li>
                ))}
              </ol>
            )}
          </div>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={
            draft === undefined ||
            stale ||
            selected.join(",") === direct.join(",")
          }
          onClick={() => {
            if (draft !== undefined) write.mutate(draft);
          }}
        >
          Save fleets
        </Button>
        {stale ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={reviewFleetDraft}
          >
            Review latest version
          </Button>
        ) : null}
      </fieldset>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();

          if (!busy && repositoryPattern.test(repository))
            write.mutate({
              repository,
              enable: false,
              version: catalogueVersion,
              input: name,
            });
        }}
      >
        <label
          htmlFor="initiative-repository"
          className="flex flex-col gap-1 text-sm font-medium"
        >
          GitHub repository
          <Input
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
            id="initiative-repository"
            placeholder="owner/repo"
            maxLength={140}
            disabled={busy}
          />
        </label>
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={
            busy ||
            !repositoryPattern.test(repository) ||
            catalogue.data?.items.some((item) => item.repository === repository)
          }
        >
          Add repository
        </Button>
      </form>
      {usage.failed ? (
        <p role="alert" className="text-sm">
          Could not check project links.{" "}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={usage.handleRetry}
          >
            Retry project links
          </Button>
        </p>
      ) : null}
      {catalogue.data?.items.length ? (
        <ul
          aria-label="Initiative repositories"
          className="divide-y divide-line border-y border-line"
        >
          {catalogue.data.items.map((item) => (
            <RepositoryRow
              key={item.repository}
              item={item}
              linked={usage.links.get(item.repository.toLowerCase())}
              busy={busy}
              cannotRemove={cannotRemove}
              onCheckout={(enable) => {
                write.mutate({
                  repository: item.repository,
                  enable,
                  version: catalogueVersion,
                });
              }}
              onRemove={() => {
                setRemoval({
                  repository: item.repository,
                  version: catalogue.data.version,
                });
              }}
            />
          ))}
        </ul>
      ) : null}
      {removal ? (
        <RemoveRepositoryDialog
          removal={removal}
          version={catalogue.data?.version}
          linked={usage.links.has(removal.repository.toLowerCase())}
          disabled={cannotRemove}
          onCancel={() => {
            setRemoval(undefined);
          }}
          onConfirm={() => {
            write.mutate({ ...removal, remove: true });
            setRemoval(undefined);
          }}
        />
      ) : null}
      {errorText ? (
        <p role="alert" className="text-sm">
          {errorText}
        </p>
      ) : null}
      <RefreshNotice failed={catalogue.isError || fleets.isError} />
    </Panel>
  );
}
