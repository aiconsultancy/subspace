/** IDs of the Customer portal records, in a block no other fixture uses. */
const blocks = {
  cycle: 0,
  comment: 1,
  todo: 2,
  evidence: 3,
  image: 4,
  pullRequest: 5,
  document: 6,
  file: 7,
  approval: 8,
  decisionComment: 9,
} as const;

export function webId(kind: keyof typeof blocks, sequence: number) {
  return `00000000-0000-4000-8000-00000004${String(blocks[kind])}${String(sequence).padStart(3, "0")}`;
}

/** The documents, which decisions that approve them and links to them name. */
export const webDocumentIds = {
  changePlanDesign: webId("document", 1),
  planChangesSpec: webId("document", 2),
  releasePlan: webId("document", 3),
  invoicesReleasePlan: webId("document", 4),
  brief: webId("document", 101),
  billing: webId("document", 102),
  supportGuide: webId("document", 103),
} as const;

/** The pages below the guide for support. */
export const supportPageIds = {
  partMonth: webId("document", 104),
  sum: webId("document", 105),
  twoChanges: webId("document", 106),
  portuguese: webId("document", 107),
  refunds: webId("document", 108),
  creditNotes: webId("document", 109),
  approval: webId("document", 110),
  receipts: webId("document", 111),
} as const;
