import type { ArtifactRef } from "@mars/contracts";
import type { ShellBridge } from "../shared/methods";
import { verifyArtifact } from "./verify";

export type ArtifactView = {
  ref: ArtifactRef;
  content?: string;
  status: "verified" | "rejected" | "not rendered";
  message?: string;
};

export const MAX_RENDERED_ARTIFACT_BYTES = 256 * 1024;
const TEXT_MEDIA_TYPES = new Set(["application/json", "application/x-ndjson"]);

export function textLike(mediaType: string): boolean {
  const media = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  return media.startsWith("text/") || TEXT_MEDIA_TYPES.has(media);
}

export function decodeBase64Utf8(
  dataBase64: string,
  { preserveBOM = false } = {},
): string {
  const bytes = Uint8Array.from(atob(dataBase64), (character) =>
    character.charCodeAt(0),
  );
  return new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: preserveBOM,
  }).decode(bytes);
}

export async function loadTaskArtifact(
  fetch: ShellBridge["tasks.artifact"],
  task_id: string,
  ref: ArtifactRef,
): Promise<ArtifactView> {
  if (
    !textLike(ref.media_type) ||
    ref.byte_length > MAX_RENDERED_ARTIFACT_BYTES
  )
    return { ref, status: "not rendered" };
  try {
    const fetched = await fetch({ task_id, artifact: ref });
    if (!fetched.ok)
      return {
        ref,
        status:
          fetched.error.kind === "hash_mismatch" ? "rejected" : "not rendered",
      };
    if (!(await verifyArtifact(ref, fetched.result, globalThis.crypto.subtle)))
      return { ref, status: "rejected" };
    try {
      return {
        ref,
        status: "verified",
        content: decodeBase64Utf8(fetched.result.data_base64, {
          preserveBOM: true,
        }),
      };
    } catch {
      return {
        ref,
        status: "not rendered",
        message: "not valid UTF-8 · not rendered",
      };
    }
  } catch {
    return { ref, status: "not rendered" };
  }
}
