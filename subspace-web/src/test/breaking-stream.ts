/** The real transport against a stream that breaks after each event it sends. */
import { HttpResponse, http } from "msw";

import { createFetchTransport } from "@/lib/live/transport.ts";

import { call } from "./mock-requests.ts";
import { server } from "./msw-server.ts";
import { renderApp } from "./render.tsx";
import { createTestServices } from "./services.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

/** Renames an issue, and returns the event that tells of it. */
async function rename(identifier: string) {
  const { body: issue } = await call<IssueDetail>(`/issues/${identifier}`);
  const { id: issueId, projectKey, version } = issue;

  await call(`/issues/${issueId}`, {
    method: "PATCH",
    body: { version, title: `Renamed ${identifier}` },
  });

  const data = JSON.stringify({ projectKey, issueId, identifier });

  return `event: issueChanged\ndata: ${data}\nid: ${identifier}\n\n`;
}

/**
 * Renders the app at `path`. A client that comes back from a position in
 * `missed` gets the change of the issue named there, which is then its next
 * position, and the stream breaks. Any other stays open at `start`.
 */
export async function renderBreaking(
  path: string,
  missed: Readonly<Record<string, string>>,
) {
  const asked: (string | null)[] = [];
  let watched: string[] = [];
  let end = () => {};

  server.use(
    http.get("*/api/v1/updates", async ({ request }) => {
      const after = request.headers.get("Last-Event-ID");
      const next = missed[after ?? ""];
      const ready = `event: ready\ndata: {"resumed":true}\nid: ${next ? String(after) : "start"}\n\n`;
      const text = next ? ready + (await rename(next)) : ready;

      asked.push(after);
      watched = new URL(request.url).searchParams.getAll("project");

      const body = new ReadableStream({
        start: (controller) => {
          controller.enqueue(new TextEncoder().encode(text));
          end = () => {
            controller.close();
          };
        },
      });

      if (next) end();

      return new HttpResponse(body, {
        headers: { "Content-Type": "text/event-stream" },
      });
    }),
  );

  await renderApp(path, {
    services: createTestServices({
      transport: createFetchTransport(async () => "mock-admin"),
    }),
  });

  return {
    asked,
    watched: () => watched,
    end: () => {
      end();
    },
  };
}
