/** The project's picker has no projects to show. */
export function NoProjects() {
  return (
    <div className="rounded-lg border border-line bg-background p-4 sm:p-6">
      <h2 className="text-base font-semibold text-strong">No projects yet</h2>
      <p className="mt-1 text-muted-foreground">
        Projects appear here when an administrator adds one to your initiative.
      </p>
    </div>
  );
}
