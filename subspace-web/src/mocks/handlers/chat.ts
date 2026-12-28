import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { chatServer } from "@/mocks/chat.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";

const passwordLifetimeMs = 600_000;

export const handlers = [
  http.post(
    "*/api/v1/me/irc-credential",
    mockRoute(async ({ request }) => {
      const body: unknown = await request.json();
      const server = chatServer(isRecord(body) ? String(body["host"]) : "");
      const [account = ""] = (signedInPerson().username ?? "").split("@");

      if (server === undefined)
        return problem(404, "No account sign-in for this server");

      if (account === "")
        return problem(
          409,
          "This account has no username yet. Sign in again shortly.",
        );

      return HttpResponse.json({
        account,
        password: server.issuePassword(account),
        expiresAt: new Date(Date.now() + passwordLifetimeMs).toISOString(),
      });
    }),
  ),
];
