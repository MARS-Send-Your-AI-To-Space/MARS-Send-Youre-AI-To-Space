import {
  createTwoFilesPatch,
  FILE_HEADERS_ONLY,
} from "diff/lib/patch/create.js";
import {
  IDE_MAX_OUTPUT_BYTES,
  type IdeFile,
  type IdeResult,
} from "../shared/ide";

export function previewRewind(
  disk: IdeFile,
  expectedHash: string,
  checkpoint: string,
): IdeResult {
  if (disk.hash !== expectedHash)
    return {
      ok: false,
      error:
        "This file changed on disk. Refresh and review the latest changes before rewinding.",
    };
  if (disk.text === checkpoint)
    return { ok: false, error: "This file already matches the checkpoint." };

  const patch = createTwoFilesPatch(
    "Current file",
    "Checkpoint",
    disk.text,
    checkpoint,
    undefined,
    undefined,
    { headerOptions: FILE_HEADERS_ONLY, timeout: 100, maxEditLength: 4096 },
  );
  // Show line-ending and BOM changes that would otherwise be invisible.
  const text = patch?.replaceAll("\r", "␍").replaceAll("\uFEFF", "⟨BOM⟩");
  if (!text || Buffer.byteLength(text) > IDE_MAX_OUTPUT_BYTES)
    return {
      ok: false,
      error:
        "The change is too large to preview in full. Rewind is unavailable.",
    };
  return { ok: true, kind: "diff", text };
}
