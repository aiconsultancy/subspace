import { useState } from "react";

import { describedBy, invalidWith } from "@/components/patterns/field-aria.ts";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Input, NativeSelect } from "@/components/ui/input.tsx";
import { issueEvidenceFieldLimits } from "@/integrations/issues/evidence-fields.ts";
import { useIssuePullRequests } from "@/integrations/issues/queries.ts";

const customUrl = "custom";

interface IssueEvidencePullRequestProps {
  readonly issueKey: string;
  readonly id: string;
  readonly value: string;
  readonly error: string | undefined;
  readonly onChange: (value: string) => void;
}

/** A linked pull request, or an HTTPS URL pasted into the form. */
export function IssueEvidencePullRequest({
  issueKey,
  id,
  value,
  error,
  onChange,
}: IssueEvidencePullRequestProps) {
  const { data: linked = [] } = useIssuePullRequests(issueKey);
  const [showUrl, setShowUrl] = useState(false);
  const matching = linked.some(({ url }) => url === value);
  const custom = showUrl || (!matching && value !== "");
  const urlId = `${id}-url`;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <FormField id={id} label="Pull request">
        <NativeSelect
          id={id}
          value={custom ? customUrl : value}
          onChange={(event) => {
            const next = event.target.value;

            setShowUrl(next === customUrl);
            onChange(next === customUrl ? "" : next);
          }}
        >
          <option value="">None</option>
          {linked.map((pull) => (
            <option key={pull.id} value={pull.url}>
              {`${pull.repository.fullName}#${pull.number} · ${pull.state}`}
            </option>
          ))}
          <option value={customUrl}>Paste a URL</option>
        </NativeSelect>
      </FormField>
      {custom ? (
        <FormField id={urlId} label="Pull request URL" error={error}>
          <Input
            id={urlId}
            type="url"
            value={value}
            maxLength={issueEvidenceFieldLimits.pullRequestUrl}
            placeholder="https://"
            aria-invalid={invalidWith(error)}
            aria-describedby={describedBy(error && `${urlId}-error`)}
            onChange={(event) => {
              onChange(event.target.value);
            }}
          />
        </FormField>
      ) : null}
    </div>
  );
}
