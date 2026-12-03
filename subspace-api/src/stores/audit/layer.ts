import { Effect, Layer } from "effect";
import { SelectedDatabase } from "../../db/selected";
import { AuditReader } from "./contract";
import { postgresAuditStore } from "./postgres";
import { sqliteAuditStore } from "./sqlite";

export const auditReaderLayer = Layer.effect(
  AuditReader,
  Effect.map(SelectedDatabase, (selected) =>
    selected.backend === "postgres"
      ? postgresAuditStore(selected.db)
      : sqliteAuditStore(selected.db),
  ),
);
