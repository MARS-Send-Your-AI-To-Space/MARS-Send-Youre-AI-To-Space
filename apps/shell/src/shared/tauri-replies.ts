import { z } from "zod";
import { ResultSchema } from "../main/protocol";
import { AssistantSessionSchema } from "./assistant";
import { providers } from "./cloud";
import { BRIDGE_ERROR_MESSAGES, isBridgeMethod } from "./methods";
import { PROVIDER_ISSUES, SETUP_MILESTONES } from "./setup";
import { isTeamChatMethod } from "./team-chat";
import { teamReplies } from "./team-replies";

type CheckReply = (
  command: string,
  operation: unknown,
  reply: unknown,
) => boolean;

declare global {
  interface Window {
    readonly __MARS_BIND__?: (check: CheckReply) => void;
  }
}

const str = z.string();
const bool = z.boolean();
const count = z.number().int().nonnegative();
const hash = str.regex(/^[a-f0-9]{64}$/);
const object = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
const setup = object({
  milestones: z.record(z.enum(SETUP_MILESTONES), str),
  issues: z.record(z.enum(PROVIDER_ISSUES), count),
});
const health = object({
  state: z.enum([
    "unchecked",
    "ok",
    "rate_limited",
    "auth_failed",
    "credits",
    "unavailable",
    "network",
  ]),
  at: str.optional(),
  retryAfterSeconds: count.optional(),
});
const provider = object({ id: str, label: str });
const assistant = z.discriminatedUnion("ok", [
  object({
    ok: z.literal(true),
    workspace: hash,
    sessions: AssistantSessionSchema.extend({
      forkedFrom: str.uuid().optional(),
    })
      .array()
      .max(100),
    configured: bool,
    canConfigure: bool,
    activeProvider: provider.extend({ model: str, free: bool }).optional(),
    configuredProviders: provider.array().optional(),
    health: health.optional(),
    setup: setup.optional(),
  }),
  object({
    ok: z.literal(false),
    error: str,
    reloadHistory: bool.optional(),
    health: health.optional(),
    setup: setup.optional(),
  }),
]);

const success = z.literal(true);
const done = object({ ok: success, kind: z.literal("done") });
const file = object({
  ok: success,
  kind: z.literal("file"),
  file: object({ path: str, text: str, hash }),
});
const diff = object({ ok: success, kind: z.literal("diff"), text: str });
const ide = {
  workspace: object({
    ok: success,
    kind: z.literal("workspace"),
    workspace: object({ id: hash, label: str }),
  }),
  list: object({
    ok: success,
    kind: z.literal("list"),
    entries: object({ path: str, name: str, directory: bool }).array(),
    capped: bool,
  }),
  read: file,
  save: file,
  previewRewind: diff,
  find: object({
    ok: success,
    kind: z.literal("find"),
    matches: object({ path: str, line: count, text: str }).array(),
    capped: bool,
  }),
  changes: object({
    ok: success,
    kind: z.literal("changes"),
    branch: str,
    changes: object({ path: str, status: str }).array(),
    capped: bool.optional(),
  }),
  diff,
  run: object({
    ok: success,
    kind: z.literal("run"),
    output: str,
    exitCode: z.number().int().nullable(),
    stopped: bool,
  }),
  stop: done,
  copy: done,
};
const extensions = {
  list: object({
    id: str,
    name: str,
    kind: z.enum(["mcp", "skill", "plugin"]),
    description: str,
    permissions: str.array(),
    version: str,
    installed: bool,
    removable: bool.optional(),
  }).array(),
  install: z.enum(["installed", "cancelled", "unavailable"]),
  remove: z.enum(["removed", "cancelled", "unavailable"]),
};
const uiPreferences = object({
  appearance: z.enum(["light", "dark", "mars", "system"]),
  mods: z.enum(["compact", "focus", "midnight"]).array().max(3),
}).nullable();
const importStatus = object({
  state: z.enum(["ready", "notFound", "electronRunning", "loginRequired"]),
  uiPreferences,
});
const importResult = object({
  chatsImported: count,
  forksImported: count,
  masksImported: count,
  layoutImported: bool,
  modelSettingsImported: bool,
  uiPreferences,
});
export interface ElectronImportApi {
  status(): Promise<z.infer<typeof importStatus>>;
  importProfile(login?: {
    name: string;
    password: string;
  }): Promise<z.infer<typeof importResult>>;
}
const primary = {
  profile_error: z.enum([
    "forbidden",
    "electronNotFound",
    "electronRunning",
    "electronNeedsRecovery",
    "invalidElectronProfile",
    "electronLoginRequired",
    "historyFull",
    "destinationUnavailable",
    "rollbackFailed",
  ]),
  profile_electron_import_status: importStatus,
  profile_import_electron: importResult,
  assistant_setup: setup.nullable(),
  cloud_request: object({
    phase: z.enum([
      "unavailable",
      "off",
      "code",
      "connected",
      "paused",
      "other",
    ]),
    message: str,
    providers: z.enum(providers).array().optional(),
    tasks: object({
      id: str,
      title: str,
      request: str,
      status: str,
      revision: count,
    })
      .array()
      .optional(),
    forks: object({ from: str, to: str }).array().optional(),
  }).nullable(),
  pilot_diagnostics_request: object({
    enabled: bool,
    available: bool,
    preview: str.optional(),
    message: str.optional(),
  }).nullable(),
  patch_handoff_save: z.discriminatedUnion("status", [
    object({ status: z.literal("saved"), folder: str }),
    object({ status: z.literal("cancelled") }),
    object({ status: z.literal("blocked"), reason: str }),
  ]),
  welcome_claim: bool,
  welcome_present: z.null(),
  welcome_finish: z.null(),
  menu_act: z.null(),
  set_desktop_theme: z.null(),
};

const workbenchFailure = object({
  ok: z.literal(false),
  error: object({
    kind: str.refine((k) => Object.hasOwn(BRIDGE_ERROR_MESSAGES, k)),
    message: str,
  }),
});
const ideFailure = object({ ok: z.literal(false), error: str });
function matches(
  schemas: Record<string, z.ZodTypeAny>,
  key: unknown,
  value: unknown,
) {
  return (
    typeof key === "string" &&
    Object.hasOwn(schemas, key) &&
    schemas[key]?.safeParse(value).success === true
  );
}

export const primaryReply: CheckReply = (command, operation, reply) => {
  switch (command) {
    case "assistant_request":
      return operation === "cancel"
        ? typeof reply === "boolean"
        : assistant.safeParse(reply).success;
    case "workbench_rpc":
      return (
        isBridgeMethod(operation) &&
        (workbenchFailure.safeParse(reply).success ||
          object({ ok: success, result: ResultSchema[operation] }).safeParse(
            reply,
          ).success)
      );
    case "team_chat_call":
      return isTeamChatMethod(operation) && teamReplies(operation, reply);
    case "extensions_call":
      return matches(extensions, operation, reply);
    case "ide_call":
      return (
        ideFailure.safeParse(reply).success || matches(ide, operation, reply)
      );
    case "account_call":
      return (
        reply === null || (operation !== "signOut" && typeof reply === "string")
      );
    default:
      return matches(primary, command, reply);
  }
};

const result = z.enum([
  "refused",
  "invalid",
  "unavailable",
  "cleared",
  "saved",
  "session",
]);
const settings = {
  model_settings_close: z.null(),
  model_settings_has_key: bool,
  model_settings_set_key: result,
  model_settings_open_key_page: bool,
  model_settings_set_active_chat_provider: bool,
  model_settings_add_custom_provider: result,
  model_settings_remove_custom_provider: result,
  model_settings_list_providers: object({
    activeChatProvider: str,
    preferredChatProvider: str.optional(),
    secureStorageAvailable: bool,
    providers: provider
      .extend({
        kind: z.enum(["openai-compatible", "anthropic"]),
        envVar: str,
        baseUrl: str,
        keyPageHost: str.optional(),
        placeholder: str,
        keyHint: str,
        defaultModel: str,
        freeRoute: bool,
        custom: bool,
        configured: bool,
        removable: bool,
      })
      .array(),
  }),
};
export const settingsReply: CheckReply = (command, _, reply) =>
  matches(settings, command, reply);
export const loginReply: CheckReply = (command, _, reply) =>
  command === "login_submit" && (reply === null || typeof reply === "string");
