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
        docs,
        (doc) => section("/documents/" + encodeURIComponent(doc.reference), Document),
        { concurrency: 3 },
      );
      const latest = yield* section(path, Current);
      const sectionsRead = [list, files, ...reads, latest];
      const gaps: (typeof BriefGap.Type)[] = [...work.gaps, ...sectionsRead.flatMap((s) => s.gaps)];
      const { add, extracts, lines } = briefText(gaps);
      if (
        latest.value &&
        (latest.value.version !== issue.version || latest.value.identifier !== issue.identifier)
      )
        gaps.push({ path: apiPath(path), reason: "staleIssue" });
      add(apiPath(path), issue.summary || issue.title);
      add(apiPath(path), work.description ?? "");
      const documents = reads.flatMap(({ value: doc }, index) => {
        if (!doc || !latest.value) return [];
        const { reference, revision, title } = docs[index];
        const link = apiPath("/documents/" + encodeURIComponent(reference));
        if (
          doc.archived ||
          doc.reference !== reference ||
          doc.revision !== revision ||
          doc.issueId !== docs[index].issueId ||
          doc.issueId !== latest.value?.id
        ) {
          gaps.push({ path: link, reason: doc.archived ? "archivedDocument" : "staleDocument" });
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
        if (decision.kind !== "detail" || record.status !== "accepted") continue;
        const { answer, options, decision: statement } = decision.value;
        const chosen = options.find((o) => o.id === answer.option);
        const accepted =
          answer.other?.trim() ||
          (chosen
            ? [chosen.label, chosen.description].filter(Boolean).join(" — ")
            : !answer.option && !options.length
              ? statement
              : null);
        if (!accepted) gaps.push({ path: link, reason: "missingAnswer" });
        else add(link, accepted);
        if (answer.notes) add(link, answer.notes);
      }
      const replies = new Map(work.replies.map((r) => [r.root, r.page.items]));
      for (const root of work.discussion?.items ?? []) {
        if (root.resolved) continue;
        for (const comment of [root, ...(replies.get(root.id) ?? [])]) {
          if (comment.resolved) continue;
          const link = apiPath(path + "/comments/" + encodeURIComponent(comment.id));
          for (const line of comment.body.slice(0, 10000).split(/\r?\n/u))
            if (line.trim().endsWith("?")) add(link, line, "question");
          if (comment.body.length > 10000) gaps.push({ path: link, reason: "textLimit" });
        }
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
        attachments: files.value?.items ?? [],
        extracts,
        sources: [...new Set([...work.sources, ...sectionsRead.flatMap((s) => s.sources)])],
        gaps,
        observedAt: new Date().toISOString(),
      };
    });
  }),
);
