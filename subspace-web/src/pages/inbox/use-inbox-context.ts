import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useServices } from "@/app/services-context.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useActivePeople } from "@/integrations/people/queries.ts";
import { readInboxSearch, rememberImportant } from "./filters.ts";

import type { InboxSearch } from "./filters.ts";

const route = getRouteApi("/_shell/inbox");

export function useInboxContext() {
  const { accessResets } = useServices();
  const navigate = useNavigate();
  const setSearch = route.useNavigate();
  const { me } = useIdentity();
  const search = readInboxSearch(route.useSearch(), me.userId);
  const directory = useActivePeople(undefined);

  const people = new Map(
    (directory.isError ? [] : (directory.data ?? [])).map((person) => [
      person.id,
      person.displayName,
    ]),
  );

  function changeFilters(next: InboxSearch, clear: boolean) {
    if (!clear && Boolean(next.important) !== Boolean(search.important))
      rememberImportant(me.userId, Boolean(next.important));
    void setSearch({
      replace: next.view === search.view,
      search: {
        view: next.view,
        from: next.from,
        important: next.important,
        types: next.types?.length ? next.types.join(",") : undefined,
      },
    });
  }

  return {
    search,
    people,
    navigate,
    changeFilters,
    session: accessResets.scope(),
    scope: JSON.stringify([me.userId, search]),
  };
}
