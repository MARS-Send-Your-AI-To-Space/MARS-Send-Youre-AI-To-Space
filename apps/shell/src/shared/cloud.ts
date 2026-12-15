export const CLOUD_CHANNEL = "mars:session-sync";
export type CloudRequest =
  | { action: "status" | "sync" | "disconnect" }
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
  phase: "unavailable" | "off" | "code" | "connected" | "other";
  message: string;
  tasks?: CloudTask[];
  forks?: { from: string; to: string }[];
};
export interface CloudApi {
  request(input: CloudRequest): Promise<CloudState>;
}
