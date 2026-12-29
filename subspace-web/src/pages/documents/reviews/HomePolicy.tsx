import { useState } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";
import { useSetReviewPolicy } from "@/integrations/documents/reviews.ts";
import { useMentionable } from "@/integrations/people/queries.ts";
import { placeProblem } from "@/pages/documents/place-problem.ts";

import type {
  DocumentHome,
  ReviewPolicy,
} from "@/integrations/documents/types.ts";

interface PolicyProps {
  readonly projectKey: string | null;
  readonly home: NonNullable<DocumentHome>;
  readonly policy: ReviewPolicy;
  readonly disabled: boolean;
}

const modes = {
  off: "Off",
  "home-managers": "Home managers",
  named: "Named reviewers",
};

export function HomePolicy({
  home,
  policy,
  disabled,
  projectKey,
}: PolicyProps) {
  const save = useSetReviewPolicy(home);
  const [edit, setEdit] = useState<ReviewPolicy>();
  const { mode, reviewerIds } = edit ?? policy;

  const people = useMentionable(projectKey, mode === "named");
  const stale = edit && edit.version !== policy.version;

  const invalid =
    mode === "named" &&
    (reviewerIds.length === 0 || reviewerIds.length > 100 || !people.data);

  const same =
    mode === policy.mode &&
    (mode !== "named" ||
      (reviewerIds.length === policy.reviewerIds.length &&
        reviewerIds.every((id) => policy.reviewerIds.includes(id))));

  return (
    <Panel title="Document reviews" headingLevel={2} className="text-sm">
      <FormField
        id="review-mode"
        label={`Reviewers for ${home.name}`}
        help="Applies to every document in this home. Changing the policy retires current shared drafts and requests."
      >
        <NativeSelect
          id="review-mode"
          aria-describedby="review-mode-help"
          value={mode}
          disabled={disabled || save.isPending}
          onChange={(event) => {
            const value = event.target.value;

            if (
              value === "off" ||
              value === "named" ||
              value === "home-managers"
            )
              setEdit({ ...(edit ?? policy), mode: value });
          }}
        >
          {Object.entries(modes).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </NativeSelect>
      </FormField>
      {mode === "named" ? (
        <FormField
          id="review-people"
          label="Named reviewers"
          help="Choose up to 100 people who can edit documents here."
        >
          <NativeSelect
            id="review-people"
            multiple
            value={reviewerIds}
            aria-describedby="review-people-help"
            className="h-28"
            disabled={disabled || save.isPending || !people.data}
            onChange={(event) => {
              setEdit({
                ...(edit ?? policy),
                reviewerIds: Array.from(
                  event.target.selectedOptions,
                  (option) => option.value,
                ),
              });
            }}
          >
            {people.data?.map((person) =>
              person.kind === "human" ? (
                <option key={person.id} value={person.id}>
                  {person.displayName}
                </option>
              ) : null,
            )}
            {reviewerIds.map((id) =>
              people.data?.some((person) => person.id === id) ? null : (
                <option key={id} value={id}>
                  Unavailable reviewer
                </option>
              ),
            )}
          </NativeSelect>
          {people.isError ? (
            <Button
              variant="link"
              onClick={() => {
                void people.refetch();
              }}
            >
              Reload reviewers
            </Button>
          ) : null}
        </FormField>
      ) : null}
      {stale ? (
        <Callout tone="warning">
          Someone changed the review policy.{" "}
          <Button
            variant="link"
            onClick={() => {
              setEdit(undefined);
              save.reset();
            }}
          >
            Load current settings
          </Button>
        </Callout>
      ) : null}
      {save.error && !stale ? (
        <Callout tone="error">
          {placeProblem(save.error, "review policy", {}).summary}
        </Callout>
      ) : null}
      <Button
        size="sm"
        className="self-end"
        disabled={disabled || save.isPending || same || invalid || stale}
        onClick={() => {
          save.mutate(
            {
              mode,
              version: policy.version,
              reviewerIds: mode === "named" ? reviewerIds : [],
            },
            {
              onSuccess: () => {
                setEdit(undefined);
              },
            },
          );
        }}
      >
        Save review policy
      </Button>
    </Panel>
  );
}
