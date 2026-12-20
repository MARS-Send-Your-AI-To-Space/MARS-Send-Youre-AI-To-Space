import {
  createTwoFilesPatch,
  FILE_HEADERS_ONLY,
} from "diff/lib/patch/create.js";
import {
  IDE_MAX_OUTPUT_BYTES,
  type IdeFile,
  type IdeResult,
} from "../shared/ide";

// Diff logical editor lines without hiding line-ending or BOM changes.
function previewLines(text: string, showEndings: boolean) {
  const visible = text.replaceAll("⟨", "⟨⟨").replaceAll("\uFEFF", "⟨BOM⟩");
  return showEndings
    ? visible.replaceAll("\r\n", "⟨CRLF⟩\n").replaceAll("\r", "⟨CR⟩\n")
    : visible.replace(/\r\n?/g, "\n");
}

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

  const ending =
    disk.text.match(/\r\n?|\n/)?.[0] ??
    checkpoint.match(/\r\n?|\n/)?.[0] ??
    "\n";
  const showEndings = [disk.text, checkpoint].some((value) =>
    /[\r\n]/.test(value.replaceAll(ending, "")),
  );
  const uniformEnding =
    ending === "\r\n" ? "CRLF" : ending === "\r" ? "CR" : "LF";
  const header = (value: string) =>
    !showEndings && value.includes(ending) ? uniformEnding : undefined;
  const text = createTwoFilesPatch(
    "Current file",
    "Checkpoint",
    previewLines(disk.text, showEndings),
    previewLines(checkpoint, showEndings),
    header(disk.text),
    header(checkpoint),
    { headerOptions: FILE_HEADERS_ONLY, timeout: 100, maxEditLength: 4096 },
  );
  if (!text || Buffer.byteLength(text) > IDE_MAX_OUTPUT_BYTES)
    return {
      ok: false,
      error:
        "The change is too large to preview in full. Rewind is unavailable.",
    };
  return { ok: true, kind: "diff", text };
}
