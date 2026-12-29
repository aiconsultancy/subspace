import { describe, expect, it } from "vitest";

import { picture, pictureNames } from "./pictures.ts";

describe("the sample pictures", () => {
  it.each(pictureNames)(
    "keeps %s small and in its declared type",
    async (name) => {
      const { bytes, contentType, sizeBytes } = picture(name);
      const content = await bytes();
      const [type = ""] = contentType.split("/").slice(1);

      expect(content).toHaveLength(sizeBytes);
      expect(sizeBytes).toBeLessThan(80_000);
      expect(String.fromCodePoint(...content.subarray(0, 12))).toContain(
        type.toUpperCase(),
      );
    },
  );
});
