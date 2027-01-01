/** The people directory as someone whose only access is to a project sees it. */
import { HttpResponse, http } from "msw";

import { server } from "@/test/msw-server.ts";

/**
 * Answers the organisation-wide `GET /users` as the API does for a member
 * whose only access is a direct project grant: no one but themselves
 * (left out here, as every list of people that offers "me" leaves them
 * out). Lists by project are answered by the mock as usual.
 */
export function directoryOfProjectOnlyMember() {
  server.use(
    http.get("*/api/v1/users", ({ request }) => {
      const query = new URL(request.url).searchParams;

      if (["project", "projectKeys", "view"].some((name) => query.has(name)))
        return;

      return HttpResponse.json({ items: [], nextCursor: null });
    }),
  );
}
