import type { Member } from "./identity";
import { readIssueEvidenceWith } from "./issue-evidence";
import type { ProjectEvidenceQuery } from "./project-evidence-model";
import { readProjectEvidence } from "./stores/issue-evidence/project-read";

export const projectEvidence = (
  member: Member,
  reference: string,
  query: typeof ProjectEvidenceQuery.Type,
) => readIssueEvidenceWith((store) => readProjectEvidence(store, member, reference, query));
