import { useDocumentHome } from "@/pages/documents/use-document-home.ts";
import { useDocumentReview } from "@/integrations/documents/reviews.ts";
import { HomePolicy } from "./HomePolicy.tsx";
import type { ProjectDocument } from "@/integrations/documents/types.ts";

interface ReviewSettingsProps {
  readonly document: ProjectDocument;
}

export function ReviewSettings({ document }: ReviewSettingsProps) {
  const { project } = useDocumentHome(document.home);
  const { state, query, failed } = useDocumentReview(document);

  return document.home && state?.policy.canManage ? (
    <HomePolicy
      key={document.home.id}
      projectKey={project?.key ?? null}
      home={document.home}
      policy={state.policy}
      disabled={failed || query.isFetching}
    />
  ) : null;
}
