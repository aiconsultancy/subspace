import { sqliteComparisonKey } from "./sqlite-lowercase";

// Write helpers pair each source text with its comparison key. Insert helpers require the text.
// Sparse update helpers return undefined for omitted fields, which drizzle leaves unchanged. A null
// description clears its key. The keys are write-side state: response DTOs must not carry them.

export interface IssueText {
  readonly title: string;
  readonly summary: string;
  readonly description?: string | null;
}

export interface IssueTextChanges {
  readonly title?: string;
  readonly summary?: string;
  readonly description?: string | null;
}

const nullableKey = (text: string | null) => (text === null ? null : sqliteComparisonKey(text));

export function issueTextValues(text: IssueText) {
  const description = text.description ?? null;
  return {
    title: text.title,
    titleKey: sqliteComparisonKey(text.title),
    summary: text.summary,
    summaryKey: sqliteComparisonKey(text.summary),
    description,
    descriptionKey: nullableKey(description),
  };
}

export function issueTextChanges(changes: IssueTextChanges) {
  return {
    title: changes.title,
    titleKey: changes.title === undefined ? undefined : sqliteComparisonKey(changes.title),
    summary: changes.summary,
    summaryKey: changes.summary === undefined ? undefined : sqliteComparisonKey(changes.summary),
    description: changes.description,
    descriptionKey:
      changes.description === undefined ? undefined : nullableKey(changes.description),
  };
}

export function workflowStateNameValues(state: { readonly name: string }) {
  return { name: state.name, nameKey: sqliteComparisonKey(state.name) };
}

export function workflowStateNameChanges(changes: { readonly name?: string }) {
  return {
    name: changes.name,
    nameKey: changes.name === undefined ? undefined : sqliteComparisonKey(changes.name),
  };
}
