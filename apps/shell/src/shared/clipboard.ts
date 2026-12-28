export const CLIPBOARD_CHANNEL = "mars:clipboard:write-text";
export const MAX_CLIPBOARD_BYTES = 256 * 1024;

export type ClipboardApi = {
  writeText(text: string): Promise<{ ok: boolean }>;
};
