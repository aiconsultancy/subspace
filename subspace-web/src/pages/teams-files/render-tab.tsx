import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/jetbrains-mono/index.css";
import "@/styles/app.css";
import type { TeamsHost } from "@/lib/teams-files.ts";
import { connectTab } from "@/lib/teams-files.ts";
import { createQueryClient } from "@/lib/query-client.ts";
import { TeamsFilesPage } from "@/pages/teams-files/TeamsFilesPage.tsx";

export async function renderTab(host: TeamsHost) {
  const container = document.querySelector("#root");

  if (!container) throw new Error("Missing tab container.");

  const root = createRoot(container);

  try {
    const tab = await connectTab(host);
    root.render(
      tab ? (
        <QueryClientProvider client={createQueryClient()}>
          <TeamsFilesPage api={tab.api} chatId={tab.chatId} />
        </QueryClientProvider>
      ) : (
        <main className="space-y-2 p-6">
          <h1 className="text-xl font-semibold">Add Project files</h1>
          <p>
            Save this tab to upload files for the linked Subspace project. Each
            person sees their own uploads here. Project members can access the
            attachments in Subspace.
          </p>
        </main>
      ),
    );
  } catch {
    root.render(
      <main className="space-y-2 p-6">
        <h1 className="text-xl font-semibold">Project files</h1>
        <p role="alert">
          Open this tab in a linked Teams group chat. If it is already open
          there, reload the tab or ask the project administrator for help.
        </p>
      </main>,
    );
  }
}
