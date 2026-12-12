import { isUuid } from "./validation";

/** The prefix of a chat upload's short reference. */
export const chatUploadReferencePrefix = "UPL-";
/** The prefix of a project attachment's short reference. */
export const projectAttachmentReferencePrefix = "ATT-";

/** The pattern of a short reference with this prefix: the prefix, then 22 base64url characters. */
export const shortReferencePattern = (prefix: string) =>
  new RegExp(`^${prefix}[A-Za-z0-9_-]{22}$`, "u");

/**
 * A short, URL-safe reference to a UUID: a fixed prefix of three capitals and a hyphen, then the
 * UUID's 16 bytes in base64url. It names a record without granting access to it.
 */
export function shortReference(prefix: string, id: string) {
  return `${prefix}${Buffer.from(id.replaceAll("-", ""), "hex").toString("base64url")}`;
}

/** The UUID a short reference with this prefix names, or null for anything else. */
export function uuidFromShortReference(prefix: string, value: string) {
  if (!shortReferencePattern(prefix).test(value)) return null;
  const hex = Buffer.from(value.slice(prefix.length), "base64url").toString("hex");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return isUuid(id) && shortReference(prefix, id) === value ? id : null;
}
