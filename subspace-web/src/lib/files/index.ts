/**
 * Files for the viewer, thumbnails and downloads: what kind a file is, when
 * it is too big to preview, safe names, `Content-Disposition`, and the
 * memory of fetched files and their object URLs. Framework-free.
 */

export {
  BLOB_CACHE_MAX_BYTES,
  BLOB_CACHE_MAX_FILE_BYTES,
  BLOB_CACHE_MAX_FILES,
  FileBlobCache,
  browserObjectUrls,
  type FileBlobCacheOptions,
  type FileBytes,
  type ObjectUrlFactory,
  type ObjectUrlLease,
} from "./blob-cache.ts";

export {
  dataUrl,
  downloadBlob,
  leadingBytes,
  pdfBlob,
  readTextPreview,
  retype,
  saveBlob,
  type SaveBlobOptions,
} from "./blob-sources.ts";

export {
  decodeExtendedValue,
  dispositionFileName,
  dispositionParameters,
  parseContentDisposition,
  type ContentDisposition,
} from "./content-disposition.ts";

export {
  DEFAULT_DOWNLOAD_NAME,
  bareFileName,
  cleanFileName,
  isUnsafeNameCharacter,
  safeDownloadName,
  withExtension,
} from "./download-name.ts";

export {
  DOCX_TYPE,
  PDF_TYPE,
  PPTX_TYPE,
  SIGNATURE_BYTES,
  SVG_TYPE,
  XLSX_TYPE,
  baseContentType,
  fileBadge,
  fileCategory,
  fileExtension,
  fileSummary,
  fileTypeLabel,
  formatFileSize,
  hasPdfSignature,
  hasZipSignature,
  isGenericType,
  isImageType,
  isIssueFileUrl,
  isSvgType,
  officeFormat,
  type FileCategory,
  type OfficeFormat,
} from "./file-kind.ts";

export {
  OFFICE_PREVIEW_MAX_BYTES,
  PREVIEW_CARD_MESSAGES,
  TEXT_PREVIEW_MAX_BYTES,
  THUMBNAIL_MAX_BYTES,
  canThumbnail,
  choosePreview,
  isPreviewable,
  planPreview,
  type FileFacts,
  type PreviewCardReason,
  type PreviewChoice,
  type ServedFile,
} from "./preview-plan.ts";
