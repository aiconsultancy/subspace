import { Effect, Schema } from "effect";
import { accountFor, apiPath } from "../_subspace/client.ts";
import { pageOf, SubspaceReference } from "../_subspace/schemas.ts";
import { sections } from "../_subspace/sections.ts";
import { PrepareIssueWork } from "../prepare-issue-work/contract.ts";
import { Attachment, PrepareFeatureWork, type BriefGap } from "./contract.ts";
import { briefText } from "./extract.ts";

const Metadata = Schema.Struct({
  reference: SubspaceReference,
  revision: Schema.Int,
  title: Schema.String,
  issueId: Schema.String,
  archived: Schema.Boolean,
});
const Document = Schema.Struct({ ...Metadata.fields, content: Schema.String });
const Current = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  version: Schema.Int,
});

export const PrepareFeatureWorkLive = PrepareFeatureWork.live(
  Effect.gen(function* () {
    const prepare = yield* PrepareIssueWork;
    return Effect.fn(function* (input, { secrets }) {
      const work = yield* prepare(input);
      const { issue } = work;
      const path = "/issues/" + encodeURIComponent(issue.identifier);
      const { section, page } = sections(accountFor(secrets.SUBSPACE_TOKEN).get);
      const [list, files] = yield* Effect.all(
        [
          page(path + "/documents", pageOf(Metadata), { limit: "5" }),
          page(path + "/attachments", pageOf(Attachment), { limit: "20" }),
        ],
        { concurrency: 2 },
      );
      const docs = list.value?.items ?? [];
      const reads = yield* Effect.forEach(
        docs.slice(0, 5),
        (doc) => section("/documents/" + encodeURIComponent(doc.reference), Document),
        { concurrency: 3 },
      );
      const latest = yield* section(path, Current);
      const sectionsRead = [list, files, ...reads, latest];
      const gaps: (typeof BriefGap.Type)[] = [...work.gaps, ...sectionsRead.flatMap((s) => s.gaps)];
      const { add, extracts, lines } = briefText(gaps);
      if (docs.length > 5 || (files.value?.items.length ?? 0) > 20)
        gaps.push({ path: apiPath(path), reason: "sourceLimit" });
      if (
        latest.value &&
        (latest.value.version !== issue.version || latest.value.identifier !== issue.identifier)
      )
        gaps.push({ path: apiPath(path), reason: "staleIssue" });
      add(apiPath(path), issue.summary || issue.title);
      add(apiPath(path), work.description ?? "");
      const documents = reads.flatMap(({ value: doc }, index) => {
        if (!doc) return [];
        const { reference, revision, title } = docs[index];
        const link = apiPath("/documents/" + encodeURIComponent(reference));
        if (
          doc.archived ||
          doc.reference !== reference ||
          doc.revision !== revision ||
          doc.issueId !== docs[index].issueId ||
          doc.issueId !== latest.value?.id
        ) {
          gaps.push({ path: link, reason: "staleDocument" });
          return [];
        }
        add(link, doc.content);
        return [{ reference, title, revision, path: link }];
      });
      const openDecisions: string[] = [];
      for (const decision of work.decisions?.items ?? []) {
        const record = decision.value;
        const link = apiPath("/decisions/" + encodeURIComponent(record.identifier));
        if (record.status === "proposed") {
          openDecisions.push(record.identifier);
          add(link, record.title, "question");
        }
        if (decision.kind === "detail" && record.status === "accepted")
          add(link, decision.value.decision);
      }
      for (const comment of work.discussion?.items ?? []) {
        if (!comment.resolved && comment.body.trim().endsWith("?"))
          add(
            apiPath(path + "/comments/" + encodeURIComponent(comment.id)),
            comment.body,
            "question",
          );
      }
      return {
        issue,
        requirements: lines("requirement"),
        acceptanceCriteria: lines("acceptance"),
        unansweredQuestions: lines("question"),
        openDecisions,
        dependencies: (work.relations?.items ?? []).map(({ identifier, kind, title, version }) => ({
          identifier,
          kind,
          title,
          version,
        })),
        documents,
        attachments: files.value?.items.slice(0, 20) ?? [],
        extracts,
        sources: [...new Set([...work.sources, ...sectionsRead.flatMap((s) => s.sources)])],
        gaps,
        observedAt: new Date().toISOString(),
      };
    });
  }),
);
