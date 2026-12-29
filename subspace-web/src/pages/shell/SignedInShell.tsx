import { AppShell } from "./AppShell.tsx";
import { WorkspaceSearch } from "./search/WorkspaceSearch.tsx";
import { useShellSync } from "./use-shell-sync.ts";

/** Every signed-in page's shell, kept in step with the server and searchable from any part of it. */
export function SignedInShell() {
  useShellSync();

  return (
    <WorkspaceSearch>
      <AppShell />
    </WorkspaceSearch>
  );
}
