import { FolderOpen, RefreshCw, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useTeamsFiles } from "@/integrations/teams-files/queries.ts";
import { isApiError, toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";
import { accept, checkSelection } from "./selection.ts";
import { FileRow } from "./FileRow.tsx";

import type { TabProps } from "@/integrations/teams-files/queries.ts";

function lostAccess(error: unknown) {
  return (
    isApiError(error) &&
    ["unauthorised", "accessRequired", "forbidden", "notFound"].includes(
      error.kind,
    )
  );
}

export function TeamsFilesPage({ api, chatId }: TabProps) {
  const { files, upload } = useTeamsFiles(api, chatId);
  const chooser = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState<File | null>(null);
  const checked = selected ? checkSelection(selected) : null;
  const project = files.data?.pages[0]?.project;

  const error =
    isApiError(upload.error) &&
    upload.error.kind !== "forbidden" &&
    lostAccess(upload.error)
      ? upload.error
      : files.error;

  if (error && (!files.data || lostAccess(error)))
    return (
      <main className="p-6">
        <h1 className="mb-4 text-xl font-semibold">Project files</h1>
        <ProblemState
          what="project files"
          error={toApiError(error)}
          onRetry={() => {
            void files.refetch();
          }}
        />
        <p className="mt-4">
          Check that this group chat is linked to your project and that you have
          access. Reopen the tab to sign in again.
        </p>
      </main>
    );

  if (!files.data)
    return (
      <main className="p-6">
        <output>Loading your uploads…</output>
      </main>
    );
  const items = files.data.pages.flatMap((page) => page.items);

  function submit() {
    if (!selected || !checked?.accepted || upload.isPending) return;
    upload.mutate(
      { file: selected, type: checked.type },
      {
        onSuccess: () => {
          setSelected(null);
        },
      },
    );
  }

  return (
    <main className="mx-auto max-w-5xl space-y-6 p-4 sm:p-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold tracking-tight text-strong">
            Project files
          </h1>
          <span className="rounded-md border border-line bg-card px-2 py-1 font-mono text-sm break-all">
            {project}
          </span>
        </div>
        <Button
          type="button"
          disabled={upload.isPending}
          onClick={() => chooser.current?.click()}
        >
          <Upload aria-hidden="true" />
          Choose file
        </Button>
        <input
          ref={chooser}
          hidden
          type="file"
          aria-label="Project attachment"
          accept={accept}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];

            if (file) {
              upload.reset();
              setSelected(file);
            }

            event.currentTarget.value = "";
          }}
        />
      </header>
      <div className="rounded-lg border border-line bg-card p-4">
        <p className="font-medium text-strong">
          Uploads become project attachments that people with project access can
          read.
        </p>
        <p className="mt-1 text-muted-foreground">
          Choose one file up to 10 MB. Copy its ATT reference to share it in
          this chat.
        </p>
        {selected ? (
          <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-line pt-4">
            <div className="min-w-0 flex-1 basis-48">
              <p className="font-medium break-all">{selected.name}</p>
              <p className="text-sm text-muted-foreground">{checked?.size}</p>
            </div>
            <Button
              type="button"
              variant="outline"
              disabled={upload.isPending}
              onClick={() => {
                upload.reset();
                setSelected(null);
              }}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={!checked?.accepted || upload.isPending}
              onClick={submit}
            >
              {upload.isPending ? "Uploading…" : "Upload to project"}
            </Button>
          </div>
        ) : null}
        {checked && !checked.accepted ? (
          <p role="alert" className="mt-3 text-danger">
            {checked.refusal}
          </p>
        ) : null}
        {upload.isError ? (
          <p role="alert" className="mt-3 text-danger">
            {writeProblem(toApiError(upload.error), "file")}
          </p>
        ) : null}
        {upload.isSuccess ? (
          <output className="mt-3 block break-all">
            Uploaded {upload.data.fileName} ·{" "}
            <code>{upload.data.reference}</code>
          </output>
        ) : null}
      </div>
      <section aria-labelledby="uploads">
        <div className="flex items-center justify-between border-b border-line pb-3">
          <h2 id="uploads" className="text-heading font-semibold text-strong">
            My uploads
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={files.isFetching}
            onClick={() => {
              void files.refetch();
            }}
          >
            <RefreshCw aria-hidden="true" />
            {files.isFetching ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
        <RefreshNotice failed={files.isError} />
        {items.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-12 text-muted-foreground">
            <FolderOpen aria-hidden="true" size={32} />
            <p>You haven’t uploaded any files to this project yet.</p>
          </div>
        ) : (
          <ul className="divide-y divide-line">
            {items.map((file) => (
              <FileRow key={file.reference} file={file} />
            ))}
          </ul>
        )}
        {files.hasNextPage ? (
          <Button
            type="button"
            variant="outline"
            disabled={files.isFetching}
            onClick={() => {
              void files.fetchNextPage();
            }}
          >
            Show more
          </Button>
        ) : null}
      </section>
    </main>
  );
}
