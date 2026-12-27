import { describe, expect, it } from "vitest";

import {
  lackingPictures,
  readSamplePictures,
  strayPictures,
} from "./sample-pictures.ts";

function file(path: string, content: string) {
  return { path, content: Buffer.from(content) };
}

const picture = file("invoices.webp", "RIFF: a sample picture");
const inline = `export default"data:image/webp;base64,${picture.content.toString("base64")}"`;

describe("the sample pictures in a build", () => {
  it("are found inlined or as a file", () => {
    const files = [
      file("assets/index-a1.js", "console.log(1)"),
      file("assets/c3.js", inline),
      file("assets/d4.webp", picture.content.toString()),
      file("assets/logo.webp", "RIFF: the app's own logo"),
    ];

    const message =
      'mock code in the production build: the picture "invoices.webp"';

    expect(strayPictures(files, [picture])).toStrictEqual([
      { file: "assets/c3.js", message },
      { file: "assets/d4.webp", message },
    ]);
  });

  it("must all be in a mock build", () => {
    const pictures = readSamplePictures();
    const [first, ...others] = pictures;

    expect(pictures.length).toBeGreaterThan(10);
    expect(
      lackingPictures(others, pictures).map(({ message }) => message),
    ).toStrictEqual([
      `the mock build lacks the picture "${String(first?.path)}", so the production scan proves nothing`,
    ]);
  });
});
