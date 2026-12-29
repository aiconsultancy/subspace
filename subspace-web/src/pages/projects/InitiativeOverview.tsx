import { getRouteApi } from "@tanstack/react-router";
import { InitiativeView } from "./InitiativeView.tsx";

const route = getRouteApi("/_shell/initiatives/$id");

export function InitiativeOverview() {
  const { id } = route.useParams();
  const { title } = route.useLoaderData();

  return (
    <InitiativeView
      key={id}
      initiativeId={id}
      routeId={route.id}
      tabTitle={title}
    />
  );
}
