import { getRouteApi } from "@tanstack/react-router";

import { PagePlaceholder } from "@/components/patterns/PagePlaceholder.tsx";

const route = getRouteApi("/_shell/documents/$reference");

export function DocumentPage() {
  const { reference } = route.useParams();

  return (
    <PagePlaceholder
      title={reference}
      description="A document by its reference."
    />
  );
}
