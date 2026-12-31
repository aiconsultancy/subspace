/** Test support: watches the SQL of an API that a test starts. */
import { Tracer } from "effect";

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
