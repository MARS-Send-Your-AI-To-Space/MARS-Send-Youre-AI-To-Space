import type { DesktopExtensions } from "../runtime/extension-catalog";
import type { AccountApi } from "./accounts";
import type { AssistantApi } from "./assistant";
import type { CloudRequest, CloudState } from "./cloud";
import type { DesktopModelSettings } from "./desktop-model";
import type { IdeApi } from "./ide";
import type { MenuAction } from "./menu";
import type { ShellBridge } from "./methods";
import type { PatchHandoffApi } from "./patch-handoff";
import type {
  PilotDiagnosticsRequest,
  PilotDiagnosticsState,
} from "./pilot-diagnostics";
import type { ElectronImportApi } from "./tauri-replies";
import type { TeamChatBridgeApi } from "./team-chat";
import type { WelcomeApi } from "./welcome";

export type DesktopHostRuntime = "electron" | "tauri";
export type DesktopHostWindowKind = DesktopHostWindowApis["windowKind"];
export type DesktopHostUnsubscribe = () => void;

export type DesktopHostTransportError = {
  readonly kind: "desktop_host_transport";
  readonly code: "unavailable" | "refused" | "invalid_response" | "internal";
  readonly message: string;
};

export interface DesktopHostBaseApis {
  readonly workbench: Required<ShellBridge>;
  readonly assistant: Omit<
    Required<AssistantApi>,
    "onWorkbenchChanged" | "cancel"
  > &
    Pick<AssistantApi, "cancel"> & {
      onWorkbenchChanged(refresh: () => void): DesktopHostUnsubscribe;
    };
  readonly teamChat: TeamChatBridgeApi;
  readonly patchHandoff: PatchHandoffApi;
  readonly ide: IdeApi;
  readonly pilotDiagnostics: {
    request(
      request: PilotDiagnosticsRequest,
    ): Promise<PilotDiagnosticsState | undefined>;
  };
  readonly onIdeEdit?: (
    listener: (action: "undo" | "redo") => void,
  ) => DesktopHostUnsubscribe;
}

export interface DesktopHostManagedApis {
  readonly electronImport?: ElectronImportApi;
  readonly welcome: WelcomeApi;
  readonly menu: {
    act(action: MenuAction): Promise<void>;
  };
  readonly extensions: Required<DesktopExtensions>;
  readonly account: AccountApi;
  readonly cloud: {
    request(input: CloudRequest): Promise<CloudState | null>;
  };
}

export type DesktopHostSettingsApi = Required<DesktopModelSettings>;

export interface DesktopHostLoginApi {
  readonly enrolling: boolean;
  readonly singleAccount?: boolean;
  submit(
    action: "create" | "login",
    name: string,
    password: string,
  ): Promise<string | null>;
}

export interface DesktopHost
  extends DesktopHostBaseApis,
    Partial<DesktopHostManagedApis> {
  readonly runtime: DesktopHostRuntime;
}

export type DesktopHostWindowApis =
  | (DesktopHost & { readonly windowKind: "primary" })
  | {
      readonly windowKind: "settings";
      readonly runtime: DesktopHostRuntime;
      readonly modelSettings: DesktopHostSettingsApi;
    }
  | {
      readonly windowKind: "login";
      readonly runtime: DesktopHostRuntime;
      readonly login: DesktopHostLoginApi;
    };
