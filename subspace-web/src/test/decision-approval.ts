import { people } from "@/mocks/fixtures/people.ts";
import { findReadable, saveRecord } from "@/mocks/handlers/decisions-store.ts";

/** The mock's stored approval, now under a new rule requiring Ada alone. */
export function reviewerRule(reference: string) {
  const record = findReadable(reference);

  if (!record?.approvalProgress) throw new Error(`No rule on ${reference}`);

  const ruled = {
    ...record,
    approvalProgress: {
      ...record.approvalProgress,
      mode: "all" as const,
      approvers: [people.ada.id],
      ruleVersion: "00000000-0000-4000-8000-000000004901",
    },
  };

  return {
    apply: () => saveRecord(ruled),
    clear: () => saveRecord({ ...record, approvalProgress: null }),
  };
}
