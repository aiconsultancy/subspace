import { useId } from "react";

import { FormField } from "@/components/patterns/FormField.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Textarea } from "@/components/ui/input.tsx";

import { DraftActions } from "./DraftActions.tsx";
import { useInitiativeDraft } from "./use-initiative-draft.ts";

import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";

export function ChannelsEditor({
  initiative,
}: {
  readonly initiative: InitiativeDetail;
}) {
  const id = useId();

  const draft = useInitiativeDraft<{ channels: string }>(initiative);

  const channels = draft.values?.channels ?? initiative.channels;

  return (
    <Panel title="Channel settings" headingLevel={2}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();

          if (channels !== initiative.channels)
            draft.save((version) => ({
              kind: "channels",
              body: { channels, version },
            }));
        }}
      >
        <FormField id={id} label="Channels">
          <Textarea
            id={id}
            rows={3}
            maxLength={8192}
            value={channels}
            disabled={draft.pending}
            onChange={(event) => {
              draft.edit({ channels: event.target.value });
            }}
          />
        </FormField>
        <DraftActions
          draft={draft}
          label="Save channels"
          blocked={channels === initiative.channels}
          latest={
            <p className="whitespace-pre-wrap break-words">
              {initiative.channels || "No channels"}
            </p>
          }
        />
      </form>
    </Panel>
  );
}
