/** Test support: watches the SQL of an API that a test starts. */
import { Tracer } from "effect";

/** What each part of one load of a caller's access reads: the mode, then their grants. */
export const accessMode = '"initiative_access_mode"';
export const initiativeGrants = 'from "initiatives" left join "initiative_memberships"';
export const projectGrants = 'from "project_memberships"';

/** Calls `before` with the text of each SQL statement just before it runs, and keeps no span. */
export const statementTracer = (before: (sql: string) => void) =>
  Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      span.attribute = (key, value) => {
        if (key === "db.query.text") before(String(value));
      };
      return span;
    },
  });
