export interface ProcessRecord {
  pid: number;
  ppid: number;
  rssKiB: number;
  command: string;
  args: string;
}

export interface AppIdentity {
  bundlePath: string;
  bundleId?: string;
}

export type Category = "main" | "webkit" | "workbench" | "child";
export type Attribution = "root" | "descendant" | "bundle" | "launch-delta";

export interface AttributedProcess extends ProcessRecord {
  category: Category;
  attribution: Attribution;
}

export interface MemoryTotals {
  physicalBytes: number;
  rssBytes: number;
  pssBytes?: number | undefined;
  privateBytes?: number | undefined;
}

export type MemorySample = Omit<MemoryTotals, "rssBytes"> & {
  rssBytes?: number;
  source: "footprint" | "vmmap" | "top" | "smaps_rollup" | "proc_status";
};

export interface MemorySnapshot extends MemoryTotals {
  categories: Record<Category, MemoryTotals>;
  processes: (AttributedProcess & MemorySample)[];
  excluded: ProcessRecord[];
}

export type App = "electron" | "tauri";
export type Phase = "cold" | "warm";

export interface RunResult {
  app: App;
  phase: Phase;
  startupMs: number;
  cacheDropSucceeded?: boolean | undefined;
  idle: MemoryTotals;
  chat: MemoryTotals;
}

export interface LiveRun extends RunResult {
  idle: MemorySnapshot;
  chat: MemorySnapshot;
}

export interface Options {
  electronApp?: string;
  tauriApp?: string;
  coldRuns: number;
  warmRuns: number;
  output: string;
  windowWidth: number;
  windowHeight: number;
  settleMs: number;
  chatSettleMs: number;
  startupTimeoutMs: number;
  chatHook?: string;
  manualChat: boolean;
  interleave: boolean;
  exclude: string[];
  dryRun: boolean;
  fixture?: string;
  help: boolean;
}
