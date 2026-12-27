/** The Customer portal's pictures: the Change plan design at both widths. */
import { picture } from "@/mocks/fixtures/pictures.ts";

import { webId } from "./ids.ts";

import type { SampleFile } from "@/mocks/fixtures/files.ts";
import type { PictureName } from "@/mocks/fixtures/pictures.ts";

function design(sequence: number, name: PictureName): SampleFile {
  return {
    id: webId("file", sequence),
    projectKey: "WEB",
    area: "media",
    fileName: name,
    ...picture(name),
  };
}

/** By revision of WEB-DOC-1, wide first. */
export const changePlanScreens = {
  second: [
    design(1, "change-plan-wide-r2.webp"),
    design(2, "change-plan-narrow-r2.webp"),
  ],
  third: [
    design(3, "change-plan-wide-r3.webp"),
    design(4, "change-plan-narrow-r3.webp"),
  ],
} as const;

export const webFiles: readonly SampleFile[] = [
  ...changePlanScreens.second,
  ...changePlanScreens.third,
];
