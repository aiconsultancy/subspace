/**
 * A live stream for page tests: it records each opened connection, and
 * `change` sends an issue change on the newest one. It resumes for a client
 * that comes back with its `position`.
 */
import { onTestFinished } from "vitest";

import { renderApp } from "@/test/render.tsx";
import { createTestServices } from "@/test/services.ts";

import type { IssueChangeAction } from "@/lib/live/live-updates.ts";
import type { UpdateRequest, UpdateTransport } from "@/lib/live/transport.ts";
import type { RenderAppOptions } from "@/test/render.tsx";

export function liveTestTransport(badges = false, position = "first") {
  const streams: (UpdateRequest & { readonly end: () => void })[] = [];
  const server = { position };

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
      streams.at(-1)?.onEvent({ event, data: JSON.stringify(data), id: null });
    },
    reconnect: () => {
      streams.at(-1)?.onEvent({ event: "ready", data: "{}", id: null });
    },
    accessChanged: () => {
      streams.at(-1)?.onEvent({ event: "accessChanged", data: "{}", id: null });
    },
    directoryChanged: () => {
      streams
        .at(-1)
        ?.onEvent({ event: "directoryChanged", data: "null", id: null });
    },
    decisionChanged: (
      decisionId?: string,
      identifier?: string,
      action = "decision.updated",
    ) => {
      streams.at(-1)?.onEvent({
        event: "decisionChanged",
        data: JSON.stringify({ decisionId, identifier, action }),
        id: null,
      });
    },
    /** A new revision, or a change to the comment that is given. */
    documentChanged: (documentId?: string, commentId: string | null = null) => {
      streams.at(-1)?.onEvent({
        event: "documentChanged",
        data: JSON.stringify({ documentId, commentId }),
        id: null,
      });
    },
    evidenceChanged: (projectKey: string) => {
      streams.at(-1)?.onEvent({
        event: "projectEvidenceChanged",
        data: JSON.stringify({ projectKey }),
        id: null,
      });
    },
    change: (
      projectKey: string,
      issueId: string,
      identifier: string,
      action: IssueChangeAction = "issueUpdated",
      parentIdentifier: string | null = null,
    ) => {
      streams.at(-1)?.onEvent({
        event: "issueChanged",
        data: JSON.stringify({
          projectKey,
          issueId,
          identifier,
          parentIdentifier,
          version: 2,
          action,
          actorType: "user",
          occurredAt: "2026-12-04T09:00:00Z",
        }),
        id: null,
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

/** Renders the app at `path` with a live stream the test drives. */
export async function renderLive(
  path: string,
  options: RenderAppOptions & { badges?: boolean; position?: string } = {},
) {
  const live = liveTestTransport(options.badges, options.position);

  const result = await renderApp(path, {
    ...options,
    services: createTestServices({ transport: live.transport }),
  });

  return { live, ...result };
}
