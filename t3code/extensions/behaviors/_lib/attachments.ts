// SPDX-License-Identifier: MIT
/** Uploads local files so a message can carry them. @module */
import { z } from "npm:zod@4";
import type { T3Client } from "./client.ts";
import { resolvePath } from "./prompts.ts";

/** A local file to attach. */
export interface AttachmentFile {
  path: string;
  name?: string;
  mimeType?: string;
}

/** Attachment reference accepted by `t3_thread_send_attachments`. */
export interface Attachment {
  type: "image" | "file";
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
}

const UploadResult = z.object({
  attachmentId: z.string(),
  relativeUrl: z.string(),
});

const IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const TYPES_BY_EXTENSION = new Map<string, string>([
  ["csv", "text/csv"],
  ["gif", "image/gif"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["json", "application/json"],
  ["log", "text/plain"],
  ["md", "text/markdown"],
  ["pdf", "application/pdf"],
  ["png", "image/png"],
  ["txt", "text/plain"],
  ["webp", "image/webp"],
]);

/** Guess a media type from a file name. */
export function mediaType(name: string): string {
  const extension = name.split(".").at(-1)?.toLowerCase() ?? "";
  return TYPES_BY_EXTENSION.get(extension) ?? "application/octet-stream";
}

/** Upload one file and return the reference to send. */
export async function uploadFile(
  client: T3Client,
  file: AttachmentFile,
  repoDir: string,
): Promise<Attachment> {
  const path = resolvePath(file.path, repoDir);
  const name = file.name ?? file.path.split(/[\\/]/).at(-1)!;
  const mimeType = file.mimeType ?? mediaType(name);
  const bytes = await Deno.readFile(path);
  const described = {
    type: IMAGE_TYPES.has(mimeType) ? "image" as const : "file" as const,
    name,
    mimeType,
    sizeBytes: bytes.byteLength,
  };
  const { attachmentId, relativeUrl } = await client.call(
    "t3_attachment_prepare_upload",
    { upload: described },
    UploadResult,
  );
  await client.post(relativeUrl, {
    body: bytes,
    headers: { "content-type": mimeType },
  });
  return { ...described, id: attachmentId };
}
