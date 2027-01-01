/**
 * A live stream for page tests: it records each opened connection, and
 * `change` sends an issue change on the newest one. It resumes for a client
 * that comes back with its `position`.
 */
import { onTestFinished } from "vitest";

import { livePosition } from "@/mocks/state.ts";
import { renderApp } from "@/test/render.tsx";
import { createTestServices } from "@/test/services.ts";

import type { IssueChangeAction } from "@/lib/live/live-updates.ts";
import type { SseEvent } from "@/lib/live/sse-parser.ts";
import type { UpdateRequest, UpdateTransport } from "@/lib/live/transport.ts";
import type { RenderAppOptions } from "@/test/render.tsx";

export function liveTestTransport(badges = false, position = "first") {
  const streams: (UpdateRequest & { readonly end: () => void })[] = [];
  const server = { position };
  const missed: SseEvent[] = [];

  /** Sends an event now, or on the next connection while the client opens another. */
  const send = (event: string, data: unknown) => {
    const message = { event, data: JSON.stringify(data), id: null };
    const stream = streams.at(-1);

    if (stream && !stream.signal.aborted) stream.onEvent(message);
    else missed.push(message);
  };

  const transport: UpdateTransport = {
    open: async (request) => {
      const { promise, resolve } = Promise.withResolvers<undefined>();

      request.signal.addEventListener("abort", () => {
        resolve(undefined);
      });
      streams.push({
        ...request,
        end: () => {
          resolve(undefined);
        },
      });
      request.onEvent({
        event: "ready",
        data: JSON.stringify({
          badges,
          resumed: request.after === server.position,
        }),
        id: server.position,
      });

      for (const event of missed.splice(0)) request.onEvent(event);

      await promise;
    },
  };

  return {
    transport,
    /** The project keys the newest connection watches. */
    watched: () => streams.at(-1)?.projectKeys ?? [],
    connections: () => streams.length,
    /** Ends the connection, as the API does every three minutes. */
    renew: () => {
      streams.at(-1)?.end();
    },
    /** Ends it, and events are lost before the next. */
    lose: () => {
      server.position += "+";
      streams.at(-1)?.end();
    },
    badge: (
      event: "notificationsChanged" | "channelStatusChanged",
      data: unknown,
    ) => {
      send(event, data);
    },
    reconnect: () => {
      send("ready", {});
    },
    accessChanged: () => {
      send("accessChanged", null);
    },
    directoryChanged: () => {
      send("directoryChanged", null);
    },
    decisionChanged: (
      decisionId?: string,
      identifier?: string,
      action = "decision.updated",
    ) => {
      send("decisionChanged", { decisionId, identifier, action });
    },
    /** A new revision, or a change to the comment that is given. */
    documentChanged: (documentId: string, commentId: string | null = null) => {
      send("documentChanged", { documentId, commentId });
    },
    evidenceChanged: (projectKey: string) => {
      send("projectEvidenceChanged", { projectKey });
    },
    change: (
      projectKey: string,
      issueId: string,
      identifier: string,
      action: IssueChangeAction = "issueUpdated",
      parentIdentifier: string | null = null,
    ) => {
      send("issueChanged", {
        projectKey,
        issueId,
        identifier,
        parentIdentifier,
        version: 2,
        action,
        actorType: "user",
        occurredAt: "2026-12-04T09:00:00Z",
      });
    },
  };
}

type OnRequest = (
  type: "request:start",
  listener: (args: { readonly request: Request }) => void,
) => void;

/** Counts the requests whose path is exactly `path`, until the test ends. */
export function countRequests(
  events: { readonly on: OnRequest; readonly removeListener: OnRequest },
  path: string,
) {
  let count = 0;

  const note = ({ request }: { readonly request: Request }) => {
    if (new URL(request.url).pathname === path) count += 1;
  };

  events.on("request:start", note);
  onTestFinished(() => {
    events.removeListener("request:start", note);
  });

  return () => count;
}

/** Renders the app at `path` with a live stream the test drives. It goes on from the position of `/me`. */
export async function renderLive(
  path: string,
  options: RenderAppOptions & { badges?: boolean } = {},
) {
  const live = liveTestTransport(options.badges, livePosition());

  const result = await renderApp(path, {
    ...options,
    services: createTestServices({ transport: live.transport }),
  });

  return { live, ...result };
}
