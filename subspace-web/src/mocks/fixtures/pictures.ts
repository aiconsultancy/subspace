/**
 * Screenshots of the fictional Marsh product, drawn by
 * `scripts/mock-pictures/make.ts` into `src/mocks/assets/`. Each loads on
 * demand as an inlined module, so it needs no server, no service worker and
 * no base path; its size is known up front, as the API declares it.
 */
import sizes from "@/mocks/assets/sizes.json";

export type PictureName = keyof typeof sizes;

export const pictureNames = Object.keys(sizes).filter(
  (name): name is PictureName => name in sizes,
);

const modules = import.meta.glob<string>("../assets/*.{png,webp}", {
  query: "?inline",
  import: "default",
});

/** The bytes of a `data:` address. */
function decoded(address: string) {
  const text = atob(address.slice(address.indexOf(",") + 1));

  return Uint8Array.from(text, (character) => character.codePointAt(0) ?? 0);
}

async function bytesOf(name: PictureName) {
  const load = modules[`../assets/${name}`];

  if (load === undefined) throw new Error(`No picture ${name}.`);

  return decoded(await load());
}

/** A picture's type, size and bytes, for the files and evidence that show it. */
export function picture(name: PictureName) {
  return {
    contentType: name.endsWith(".png") ? "image/png" : "image/webp",
    sizeBytes: sizes[name],
    bytes: async () => bytesOf(name),
  };
}
