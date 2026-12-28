import type { DesktopHost } from "../shared/desktop-host";
import { primaryReply } from "../shared/tauri-replies";
import { createDesktopUI } from "./desktop-ui";

// Both preloads expose the same scoped globals. Browser previews have none.
export type PrimaryGlobals = {
  readonly [K in Exclude<
    keyof DesktopHost,
    "runtime" | "onIdeEdit"
  > as `mars${Capitalize<K>}`]?: DesktopHost[K];
};

window.__MARS_BIND__?.(primaryReply);

declare global {
  interface Window extends PrimaryGlobals {}
}

createDesktopUI(window);
