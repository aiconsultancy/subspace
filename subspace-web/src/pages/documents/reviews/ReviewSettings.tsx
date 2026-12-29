import { useDocumentReview } from "@/integrations/documents/reviews.ts";
import { reviewHomeKey } from "./review-home.ts";
import { HomePolicy } from "./HomePolicy.tsx";
import type { ProjectDocument } from "@/integrations/documents/types.ts";

interface ReviewSettingsProps {
  readonly document: ProjectDocument;
}

export function ReviewSettings({ document }: ReviewSettingsProps) {
  const { state, query, failed } = useDocumentReview(document);

  return document.home && state?.policy.canManage ? (
    <HomePolicy
      key={reviewHomeKey(document.home)}
      home={document.home}
      policy={state.policy}
      disabled={failed || query.isFetching}
    />
  ) : null;
}
