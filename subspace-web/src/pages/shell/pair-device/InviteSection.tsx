import { useId, useState } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";
import { inviteLifetimes } from "@/integrations/pairing/api.ts";
import { useIssueInvite } from "@/integrations/pairing/mutations.ts";

import { inviteProblem } from "./invite-problem.ts";
import { IssuedInviteView } from "./IssuedInviteView.tsx";

import type { SubmitEvent } from "react";
import type { InviteLifetime } from "@/integrations/pairing/api.ts";

const lifetimeLabels: Readonly<Record<InviteLifetime, string>> = {
  900: "15 minutes",
  3600: "1 hour",
  86_400: "1 day",
};

const selectClass =
  "h-9 w-full rounded-md border border-input bg-background px-2 text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring";

function readLifetime(value: string) {
  return inviteLifetimes.find((lifetime) => String(lifetime) === value);
}

/** Creating a one-time invite, then showing it once. */
export function InviteSection() {
  const issue = useIssueInvite();
  const [lifetime, setLifetime] = useState<InviteLifetime>(900);
  const headingId = useId();
  const lifetimeId = useId();

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    issue.mutate(lifetime);
  };

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h3 id={headingId} className="font-semibold text-strong">
        New invite
      </h3>
      <p className="text-muted-foreground">
        On the other device, open Subspace, choose Pair this browser and paste
        the invite.
      </p>
      {issue.data ? (
        <IssuedInviteView
          invite={issue.data}
          onAnother={() => {
            issue.reset();
          }}
        />
      ) : (
        <form onSubmit={onSubmit} className="flex flex-col gap-3">
          <label htmlFor={lifetimeId} className="text-[13px] font-medium">
            Works for
          </label>
          <select
            id={lifetimeId}
            value={lifetime}
            onChange={(event) => {
              setLifetime(readLifetime(event.target.value) ?? 900);
            }}
            className={selectClass}
          >
            {inviteLifetimes.map((value) => (
              <option key={value} value={value}>
                {lifetimeLabels[value]}
              </option>
            ))}
          </select>
          <Button
            type="submit"
            className="self-start"
            disabled={issue.isPending}
            aria-busy={issue.isPending}
          >
            {issue.isPending ? "Creating…" : "Create invite"}
          </Button>
        </form>
      )}
      {issue.isError ? (
        <Callout tone="error">{inviteProblem(issue.error)}</Callout>
      ) : null}
    </section>
  );
}
