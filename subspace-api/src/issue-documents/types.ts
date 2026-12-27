import { Schema, SchemaTransformation } from "effect";
import type { reviewKinds } from "../schema";
import { Uuid } from "../validation";

type SystemType = {
  readonly systemTypeId: string;
  readonly systemTypeKey: `system:${string}`;
  readonly systemTypeName: string;
};

/** The built-in types of issue documents. An ID never changes, and every organisation has the same. */
export const systemTypes = {
  spec: {
    systemTypeId: "997e8a4c-dc4a-4c22-8f9a-fc39b67ea9db",
    systemTypeKey: "system:specification",
    systemTypeName: "Specification",
  },
  requirements: {
    systemTypeId: "36f09899-011f-42e9-93ee-3374b4348083",
    systemTypeKey: "system:requirements",
    systemTypeName: "Requirements",
  },
  design: {
    systemTypeId: "3b61358d-3406-430e-a465-3777605abe2b",
    systemTypeKey: "system:design",
    systemTypeName: "Design",
  },
  general: {
    systemTypeId: "c9832b23-ba31-4b27-b9c1-e7cd371e45f6",
    systemTypeKey: "system:general",
    systemTypeName: "General",
  },
} as const satisfies Record<(typeof reviewKinds)[number], SystemType>;

const { spec, requirements, design, general } = systemTypes;

/** Decodes a built-in type's ID, in any case, to the kind that the database stores. */
export const SystemTypeId = Uuid.pipe(
  Schema.decode(SchemaTransformation.toLowerCase()),
  Schema.decodeTo(
    Schema.Literals([
      spec.systemTypeId,
      requirements.systemTypeId,
      design.systemTypeId,
      general.systemTypeId,
    ]).transform(["spec", "requirements", "design", "general"]),
  ),
);
