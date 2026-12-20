import { version } from "../../package.json" with { type: "json" };

declare const __MARS_BUILD_ID__: string;

export const desktopVersion = version;
export function buildLabel(id: string): string {
  return id === "local" ? "Local build" : `Build ${id}`;
}

export const desktopBuild = buildLabel(
  typeof __MARS_BUILD_ID__ === "undefined" ? "local" : __MARS_BUILD_ID__,
);
