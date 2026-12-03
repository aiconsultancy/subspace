import { extractOffice } from "./office-text";

declare const self: Worker;

self.onmessage = ({ data }: MessageEvent<{ contentType: string; bytes: Uint8Array }>) => {
  const { contentType, bytes } = data;
  try {
    self.postMessage(extractOffice(contentType, Buffer.from(bytes)));
  } catch {
    self.postMessage(null);
  }
};
