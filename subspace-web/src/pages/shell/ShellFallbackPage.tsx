import { Navigate, useLocation } from "@tanstack/react-router";

import { PROJECT_KEY_PATTERN } from "@/lib/refs/index.ts";
import { NotFoundPage } from "@/pages/not-found/NotFoundPage.tsx";

const sections = new Map([
  ["general", "details"],
  ["documents", "approvals"],
  ["workflow", "workflow"],
  ["repositories", "repositories"],
  ["access", "access"],
  ["archive", "archive"],
]);

/** Resolve shared settings paths inside the signed-in shell, leaving other unknown paths alone. */
export function ShellFallbackPage() {
  const path = useLocation({ select: (location) => location.pathname });
  const match = /^\/projects\/([^/]+)\/settings\/([^/]+)\/?$/u.exec(path);
  const projectKey = match?.[1]?.toUpperCase();
  const hash = sections.get(match?.[2] ?? "");

  if (!projectKey || !PROJECT_KEY_PATTERN.test(projectKey) || !hash)
    return <NotFoundPage />;

  return (
    <Navigate
      to="/projects/$projectKey/settings"
      params={{ projectKey }}
      hash={hash}
      search
      replace
    />
  );
}
