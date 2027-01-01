import { Layer, Redacted } from "effect";
import type { Resources } from "../src/api";
import type { Database } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { GithubIntegration } from "../src/github";
import { githubConfig } from "../src/github-app";
import { GithubPollState, githubPollState } from "../src/github-poll";
import { SlackDecisionRelay } from "../src/slack-decision-relay";
import { Storage } from "../src/storage";
import { auditReaderLayer } from "../src/stores/audit/layer";
import { fleetReadsLayer } from "../src/stores/fleet-reads/queries";
import { notificationsLayer } from "../src/stores/notifications/layer";
import { UpdateHub } from "../src/updates";
import { ReservedUsernames } from "../src/usernames";

export function stubResources(db: (typeof Database)["Service"]): Resources {
  const unexpectedBlobAccess = () => Promise.reject(new Error("Unexpected blob storage access."));
  return Layer.mergeAll(
    Layer.mergeAll(auditReaderLayer, notificationsLayer, fleetReadsLayer).pipe(
      Layer.provideMerge(Layer.succeed(SelectedDatabase, { backend: "postgres", db })),
    ),
    Layer.succeed(UpdateHub, {
      subscribe: () => "offline",
      position: () => null,
      remove: () => {},
      readEvent: (_event, _authority, read) => read,
    }),
    Layer.succeed(Storage, {
      put: unexpectedBlobAccess,
      get: unexpectedBlobAccess,
      range: unexpectedBlobAccess,
      delete: unexpectedBlobAccess,
    }),
    Layer.succeed(GithubIntegration, { client: null, secret: Redacted.make("") }),
    Layer.succeed(GithubPollState, githubPollState(githubConfig({}))),
    Layer.succeed(SlackDecisionRelay, null),
    Layer.succeed(ReservedUsernames, new Set<string>()),
  );
}
