// Receipt files: a photo (JPEG, PNG, WebP) or a PDF. The type is read from
// the file's first bytes, never from its name or what the browser says, and
// receipts are only ever served back with that type, as a download-safe
// response, to their owner or an admin.

import { randomBytes } from "node:crypto";

import { ValidationError } from "./validation.mjs";

export const MAX_RECEIPT_BYTES = 10 * 1024 * 1024;
export const RECEIPT_ID_RE = /^[A-Za-z0-9_-]{24}$/;

const startsWith = (bytes, sig, offset = 0) => sig.every((b, i) => bytes[offset + i] === b);

/** The receipt's type from its contents, or a ValidationError. */
export function receiptType(bytes) {
  if (!bytes || bytes.length < 12) throw new ValidationError("That file is empty or not a receipt.", {}, 400);
  if (bytes.length > MAX_RECEIPT_BYTES) throw new ValidationError("That file is too large. Keep receipts under 10 MB.", {}, 413);
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
  // ftyp + heic/heix/mif1: an iPhone photo the browser couldn't convert
  if (startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) {
    throw new ValidationError("That's an iPhone HEIC photo. Take a screenshot of it, or set the camera to Most Compatible, and upload that.", {}, 415);
  }
  throw new ValidationError("Upload a photo (JPEG, PNG or WebP) or a PDF of the receipt.", {}, 415);
}

export function newReceiptId() {
  return randomBytes(18).toString("base64url");
}

export const EXTENSION = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" };
