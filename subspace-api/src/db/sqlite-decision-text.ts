import { sqliteComparisonKey } from "./sqlite-lowercase";

// Write helpers pair each searchable decision field with its comparison key. Insert helpers supply
// every field, with PostgreSQL's empty-string defaults for the optional prose fields. Sparse update
// helpers return undefined for omitted fields, which drizzle leaves unchanged.

export interface DecisionText {
  readonly title: string;
  readonly decision: string;
  readonly context?: string;
  readonly why?: string;
  readonly implications?: string;
  readonly alternatives?: string;
}

export interface DecisionTextChanges {
  readonly title?: string;
  readonly decision?: string;
  readonly context?: string;
  readonly why?: string;
  readonly implications?: string;
  readonly alternatives?: string;
}

export function decisionTextValues(text: DecisionText) {
  const context = text.context ?? "";
  const why = text.why ?? "";
  const implications = text.implications ?? "";
  const alternatives = text.alternatives ?? "";
  return {
    title: text.title,
    titleKey: sqliteComparisonKey(text.title),
    decision: text.decision,
    decisionKey: sqliteComparisonKey(text.decision),
    context,
    contextKey: sqliteComparisonKey(context),
    why,
    whyKey: sqliteComparisonKey(why),
    implications,
    implicationsKey: sqliteComparisonKey(implications),
    alternatives,
    alternativesKey: sqliteComparisonKey(alternatives),
  };
}

export function decisionTextChanges(changes: DecisionTextChanges) {
  return {
    title: changes.title,
    titleKey: changes.title === undefined ? undefined : sqliteComparisonKey(changes.title),
    decision: changes.decision,
    decisionKey: changes.decision === undefined ? undefined : sqliteComparisonKey(changes.decision),
    context: changes.context,
    contextKey: changes.context === undefined ? undefined : sqliteComparisonKey(changes.context),
    why: changes.why,
    whyKey: changes.why === undefined ? undefined : sqliteComparisonKey(changes.why),
    implications: changes.implications,
    implicationsKey:
      changes.implications === undefined ? undefined : sqliteComparisonKey(changes.implications),
    alternatives: changes.alternatives,
    alternativesKey:
      changes.alternatives === undefined ? undefined : sqliteComparisonKey(changes.alternatives),
  };
}
