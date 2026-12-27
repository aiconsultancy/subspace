import {
  DocumentTiles,
  FileTiles,
  Markdown,
  RefText,
  attachmentFile,
} from "@/components/content/index.ts";
import { RefResolverContext } from "@/integrations/refs/queries.ts";
import {
  sampleAttachments,
  sampleFileUrl,
  sampleFiles,
  sampleImages,
} from "@/mocks/fixtures/files.ts";
import {
  sampleDocuments,
  sampleRefResolver,
} from "@/mocks/fixtures/files-refs.ts";

const markdownFile = sampleFiles.find(
  (file) => file.fileName === "release-plan.md",
);

const source = [
  "# Status",
  "",
  "PLAT-1 is in progress under PLAT-2, following D-00001-PLAT and PLAT-DOC-1. PLAT-3 is done; PLAT-999 does not exist.",
  "",
  "The change is in https://github.com/marsh/tracker/pull/43 and https://github.com/marsh/tracker/pull/999.",
  "",
  ...sampleImages(),
  "",
  "| Service | Owner | Region | Tier | Status | Next step |",
  "| --- | --- | --- | --- | --- | --- |",
  "| Sessions | Platform | Europe | Critical | Migrating | Agree the session store before the release |",
  "",
  "```",
  "curl --fail --silent https://api.example.test/v1/sessions?include=owner,region,tier&limit=200",
  "```",
  "",
  markdownFile === undefined
    ? ""
    : `See the [release plan](${sampleFileUrl(markdownFile)}).`,
  "",
].join("\n");

const diagrams = [
  "```mermaid",
  "flowchart LR",
  "  Plan --> Build --> Review",
  "```",
  "",
  "```mmd",
  "invalid diagram example",
  "```",
].join("\n");

const files = sampleAttachments().map((attachment) =>
  attachmentFile(attachment),
);

/**
 * Every content component on one page, against the mock API with the
 * sample keys, files and documents: what the content end-to-end tests
 * drive. Not part of the app.
 */
export function ContentGallery() {
  return (
    <RefResolverContext value={sampleRefResolver}>
      <main className="mx-auto flex max-w-[960px] flex-col gap-8 p-6">
        <h1 className="text-xl font-semibold">Content gallery</h1>
        <section
          aria-labelledby="gallery-markdown"
          className="flex flex-col gap-3"
        >
          <h2 id="gallery-markdown" className="text-lg font-semibold">
            Markdown
          </h2>
          <Markdown source={source} />
        </section>
        <section
          aria-labelledby="gallery-diagrams"
          className="flex flex-col gap-3"
        >
          <h2 id="gallery-diagrams" className="text-lg font-semibold">
            Diagrams
          </h2>
          <Markdown source={diagrams} />
        </section>
        <section aria-labelledby="gallery-refs" className="flex flex-col gap-3">
          <h2 id="gallery-refs" className="text-lg font-semibold">
            Reference text
          </h2>
          <p>
            <RefText text="Blocked by PLAT-1; recorded in D-00001-PLAT. Fixed in marsh/tracker#43." />
          </p>
        </section>
        <section
          aria-labelledby="gallery-files"
          className="flex flex-col gap-3"
        >
          <h2 id="gallery-files" className="text-lg font-semibold">
            Attachments
          </h2>
          <FileTiles
            tiles={files.map((file) => ({ file }))}
            label="Attachments"
          />
        </section>
        <section
          aria-labelledby="gallery-documents"
          className="flex flex-col gap-3"
        >
          <h2 id="gallery-documents" className="text-lg font-semibold">
            Documents
          </h2>
          <DocumentTiles documents={sampleDocuments} label="Documents" />
        </section>
      </main>
    </RefResolverContext>
  );
}
