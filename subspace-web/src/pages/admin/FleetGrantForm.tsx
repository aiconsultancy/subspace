import { Button } from "@/components/ui/button.tsx";
import {
  useFleetGrantChange,
  useFleetGrantSaving,
} from "@/integrations/fleets/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors } from "@/lib/api/messages.ts";

import { FleetGrantFields } from "./FleetGrantFields.tsx";
import { FleetGrantReview } from "./FleetGrantReview.tsx";
import { RemoveControl } from "./RemoveControl.tsx";
import { StatusNotice } from "./StatusNotice.tsx";
import {
  allMembers,
  eligibleForOptions,
  grantLimit,
  grantProblem,
  sameGrant,
  savedGrant,
  withRole,
  withinGrantLimit,
} from "./fleet-access.ts";

import type { GrantDraft } from "./fleet-access.ts";

interface FleetGrantFormProps {
  readonly fleetId: string;
  readonly subject: string;
  readonly name: string;
  readonly eligible: boolean;
  readonly self: boolean;
  readonly grant: Omit<GrantDraft, "version"> | undefined;
  readonly version: number;
  readonly stale: boolean;
  /** The unsaved change. Its owner asks before losing it. */
  readonly draft: GrantDraft | null;
  readonly onDraft: (draft: GrantDraft | null) => void;
  readonly onBusy: (busy: boolean) => void;
}

/** Edits or revokes the selected grant against the version the draft started from. */
export function FleetGrantForm({
  fleetId,
  subject,
  name,
  eligible,
  self,
  grant,
  version,
  stale,
  draft,
  onDraft: setDraft,
  onBusy,
}: FleetGrantFormProps) {
  const mutation = useFleetGrantChange(fleetId);
  const saving = useFleetGrantSaving(fleetId, subject);

  const base = savedGrant(grant, version);

  const value = draft ?? base;
  const { role, pairing, providers } = value;
  const error = mutation.error === null ? null : toApiError(mutation.error);
  const conflict = error?.kind === "versionConflict";

  const fieldErrors =
    error === null
      ? {}
      : splitFieldErrors(error, {
          role: "role",
          officerCode: "officerCode",
          pairing: "pairing",
          providers: "providers",
        }).fields;

  const needsReview = draft !== null && (draft.version !== version || conflict);
  const blocked = stale || saving || needsReview;
  const optionalGrants = subject !== allMembers && eligibleForOptions(role);

  const maximum = grantLimit(subject, self, base);

  const canSave =
    !blocked &&
    eligible &&
    role !== null &&
    !sameGrant(value, grant) &&
    withinGrantLimit(value, maximum);

  function update(next: Partial<GrantDraft>) {
    setDraft(
      next.role === undefined
        ? { ...value, ...next }
        : withRole(value, value, next.role),
    );

    mutation.reset();
  }

  async function apply(body: GrantDraft) {
    setDraft(body);
    onBusy(true);

    try {
      await mutation.mutateAsync({ subject, body });
      setDraft(null);
    } catch {
      // The mutation exposes the error and keeps the draft for another attempt.
    }

    onBusy(false);
  }

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();

        if (canSave) {
          void apply({
            version,
            role,
            officerCode: optionalGrants && value.officerCode,
            pairing: optionalGrants && pairing,
            providers: optionalGrants && providers,
          });
        }
      }}
    >
      <FleetGrantFields
        value={value}
        maximum={maximum}
        disabled={blocked || !eligible}
        errors={fieldErrors}
        onChange={update}
      />
      {needsReview && !mutation.isPending ? (
        <FleetGrantReview
          current={base}
          draft={draft}
          stale={stale || draft.version === version}
          allowed={eligible && withinGrantLimit(draft, maximum)}
          onReview={(keep) => {
            setDraft(keep ? { ...draft, version } : null);
            mutation.reset();
          }}
        />
      ) : null}
      {error !== null && !conflict ? (
        <StatusNotice
          notice={{ tone: "error", text: grantProblem(error, name) }}
        />
      ) : null}
      {mutation.isSuccess ? (
        <StatusNotice
          notice={{
            tone: "success",
            text:
              mutation.variables.body.role === null
                ? "Grant revoked."
                : "Grant saved.",
          }}
        />
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!canSave}>
          Save grant
        </Button>
        {grant === undefined ? null : (
          <RemoveControl
            key={version}
            name={`the grant for ${name}`}
            busy={blocked}
            onRemove={() => {
              void apply({
                version,
                role: null,
                officerCode: false,
                pairing: false,
                providers: false,
              });
            }}
          />
        )}
      </div>
    </form>
  );
}
