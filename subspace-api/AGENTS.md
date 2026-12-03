# API data access

- Prefer one handwritten, parameterised SQL statement when PostgreSQL and SQLite can share a query or set-based write. Use the existing SQL tag to bind values and compose trusted fragments. Do not interpolate values into SQL strings or build a placeholder rewriter.
- Keep Drizzle for schema and migrations. Keep typed builders for simple operations when handwritten SQL would add more code or duplicate codecs. Do not rewrite working queries just to remove ORM use.
- Use shared syntax such as `ON CONFLICT` and `RETURNING` where it preserves the operation's guarantees. Keep tenant and visibility filters, ordering and limits in SQL. Decode differing column types at the store boundary.
- Keep native locks, clocks, snapshots and commit notifications where their semantics differ. Use the owning connection and transaction. Expose shared store operations through scoped Effect services rather than making each caller select a backend. Do not add a generic CRUD or dialect framework.
- Verify shared SQL against both engines. Preserve cursor precision and check the query plan when changing an indexed access path.
