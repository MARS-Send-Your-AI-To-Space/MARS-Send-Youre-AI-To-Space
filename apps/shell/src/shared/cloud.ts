export const CLOUD_CHANNEL = "mars:session-sync";
export const providers = ["google", "github", "apple", "azure"] as const;
export type CloudProvider = (typeof providers)[number];
export const providerLabels: Record<CloudProvider, string> = {
  google: "Google",
  github: "GitHub",
  apple: "Apple",
  azure: "Microsoft",
};
export type CloudHistoryAction = "deleteHistory" | "resume";
export type CloudRequest =
  | {
      action:
        | "status"
        | "sync"
        | "disconnect"
        | "cancelOAuth"
        | CloudHistoryAction;
    }
  | { action: "oauth"; provider: CloudProvider; workspace: string }
  | { action: "email"; email: string }
  | { action: "verify"; code: string; workspace: string };

export type CloudTask = {
  id: string;
  title: string;
  request: string;
  status: string;
  revision: number;
};
export type CloudState = {
  phase: "unavailable" | "off" | "code" | "connected" | "paused" | "other";
  message: string;
  providers?: CloudProvider[];
  tasks?: CloudTask[];
  forks?: { from: string; to: string }[];
};
export interface CloudApi {
  request(input: CloudRequest): Promise<CloudState>;
}
