import { canonicalJson, sha256 } from "@mars/contracts/canonical";
import type { CustomTool, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { z } from "zod";

// Keep paths out of the serialized SDK result. Only their digests go in receipts.
export const patchPaths = Symbol("patchPaths");
const fileKey = (path: string) => `file:${sha256(path)}`;
const fileSchema = z.string().regex(/^file:[a-f0-9]{64}$/);
const stepSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string().min(1),
  call: z.string().min(1),
  file: fileSchema.optional(),
});
const receiptSchema = z.object({
  step: z.string(),
  text: z.string().nullable(),
  files: z.array(fileSchema).optional(),
});
const verificationLookup = z.object({ action: z.enum(["show", "checks"]) });
const fileMutations = new Set([
  "mars_write",
  "mars_delete",
  "mars_edit",
  "mars_replace",
]);

const uncertain =
  "Interrupted during tool execution. Its effects are unknown. Inspect the workspace or external service before continuing; do not repeat this action.";

// Unknown tools (including MCP) are assumed to have side effects.
const readOnly = new Set([
  "mars_read",
  "mars_grep",
  "mars_history",
  "mars_inbox",
  "mars_members",
  "mars_children",
  "mars_results",
  "mars_findings",
  "mars_browse_result",
  "mars_watch_evidence",
  "mars_proposals",
  "mars_graph_query",
  "mars_team_context",
  "mars_list_models_and_skills",
]);

type Step = z.infer<typeof stepSchema> & {
  text?: string | null;
  files?: string[];
};

export interface RunResume {
  steeringIds: readonly string[];
  preRecoveryIds?: ReadonlySet<string>;
  reviewedInterruption: boolean;
}

/** Reconcile the active branch before the SDK strips unmatched tool calls. */
export function runCheckpoints(
  manager: SessionManager,
  resume: RunResume | undefined,
  lifecycle: {
    readHooks: boolean;
    redactOutput(text: string): string;
    abort(error: unknown): void;
    check(signal?: AbortSignal): Promise<void>;
  },
) {
  const branch = manager.getBranch();
  const start = branch.findLastIndex(
    (entry) => entry.type === "custom" && entry.customType === "mars.run",
  );
  const steps = new Map<string, Step>();
  const replay = new Map<string, Step>();
  const steering = new Set<string>();
  const missing = new Map<string, Step>();
  let final: { content: string; id: string } | undefined;
  let outputModel: string | undefined;
  let finished: string | undefined;
  let pendingRepair = false;
  for (const entry of start < 0 ? [] : branch.slice(start)) {
    // A repair is not a new run until the bridge reserves its first request.
    if (entry.type === "custom" && entry.customType === "mars.repair_pending")
      pendingRepair = true;
    if (entry.type === "custom" && entry.customType === "mars.continue")
      pendingRepair = false;
    if (pendingRepair) continue;
    if (entry.type === "message") {
      const message = entry.message;
      if (message.role === "toolResult") missing.delete(message.toolCallId);
      if (message.role === "user" || message.role === "assistant")
        final =
          message.role === "assistant" &&
          message.stopReason === "stop" &&
          message.responseId
            ? {
                id: entry.id,
                content: message.content
                  .filter((part) => part.type === "text")
                  .map((part) => part.text)
                  .join(""),
              }
            : undefined;
      continue;
    }
    if (entry.type !== "custom") continue;
    switch (entry.customType) {
      case "mars.run":
      case "mars.continue":
        final = undefined;
        outputModel = undefined;
        finished = undefined;
        for (const id of z.array(z.string()).parse(entry.data))
          steering.add(id);
        break;
      case "mars.output_model":
        if (typeof entry.data === "string") outputModel = entry.data;
        break;
      case "mars.run_end":
        finished = entry.id;
        if (entry.data !== "completed") final = undefined;
        break;
      case "mars.step": {
        const step = stepSchema.parse(entry.data);
        steps.set(entry.id, step);
        missing.set(step.call, step);
        break;
      }
      case "mars.receipt": {
        const receipt = receiptSchema.parse(entry.data);
        const step = steps.get(receipt.step);
        if (!step || step.text !== undefined)
          throw new Error("Invalid execution checkpoint.");
        step.text = receipt.text;
        if (receipt.files) step.files = receipt.files;
        break;
      }
    }
  }
  const newSteering =
    resume?.steeringIds.filter((id) => !steering.has(id)) ?? [];
  // The host may have died after run_end but before committing the task.
  // A reviewed continuation with new steering still inherits its receipts.
  const continuing = start >= 0 && (!finished || resume?.reviewedInterruption);
  const pending = [...steps].filter(([, step]) => step.text === undefined);
  if (continuing) {
    for (const step of steps.values()) {
      // New instructions may restore an earlier version. Only the latest
      // successful write still describes the file; failed calls stay blocked.
      if (newSteering.length && step.files)
        for (const file of step.files) replay.delete(file);
      if (newSteering.length && step.file && step.text != null) {
        if (step.name === "mars_write") {
          // A successful retry supersedes the same call's earlier failure.
          replay.delete(step.key);
          replay.set(step.file, step);
          continue;
        }
        replay.delete(step.file);
      }
      replay.set(step.key, step);
    }
    for (const step of missing.values()) {
      manager.appendMessage({
        role: "toolResult",
        toolCallId: step.call,
        toolName: step.name,
        timestamp: Date.now(),
        isError: step.text == null,
        content: [{ type: "text", text: step.text ?? uncertain }],
      });
    }
  }

  async function persist(type: string, data: unknown) {
    try {
      const id = manager.appendCustomEntry(type, data);
      await manager.flush();
      return id;
    } catch (error) {
      // The SDK converts ordinary tool exceptions to model-visible errors.
      // A failed journal write must instead stop all subsequent dispatch.
      lifecycle.abort(error);
      throw new Error("Execution checkpoint persistence failed.");
    }
  }

  function restore() {
    if (!continuing) return;
    const unresolved = pending[0];
    if (
      unresolved &&
      !newSteering.some((id) => !resume?.preRecoveryIds?.has(id))
    )
      return {
        status: "paused" as const,
        checkpoint_id: unresolved[0],
        steering_deferred: true as const,
        content: `${uncertain} Send steering instructions, then resume.`,
      };
    if (!newSteering.length && final?.content)
      return {
        status: "completed" as const,
        content: lifecycle.redactOutput(final.content),
        output_model_id: outputModel,
        checkpoint_id: finished ?? final.id,
      };
  }

  const restored = restore();
  let first = true;
  const pendingRestore = () =>
    first || restored?.status === "paused" ? restored : undefined;
  return {
    get restored() {
      return pendingRestore();
    },
    begin(repair = false) {
      const outcome = pendingRestore();
      if (outcome) {
        first = false;
        return outcome;
      }
      if (first && continuing) {
        for (const [step] of pending)
          manager.appendCustomEntry("mars.receipt", { step, text: null });
        manager.appendCustomEntry("mars.continue", newSteering);
      } else {
        replay.clear();
        if (repair) manager.appendCustomEntry("mars.repair_pending", null);
        else manager.appendCustomEntry("mars.run", resume?.steeringIds ?? []);
      }
      first = false;
      return undefined;
    },
    end(status: string) {
      return manager.appendCustomEntry("mars.run_end", status);
    },
    wrap(tool: CustomTool): CustomTool {
      const hookedRead =
        lifecycle.readHooks &&
        (tool.name === "mars_read" || tool.name === "mars_grep");
      if (readOnly.has(tool.name) && !hookedRead) return tool;
      return {
        ...tool,
        async execute(call, params, update, context, signal) {
          if (
            tool.name === "mars_verify" &&
            verificationLookup.safeParse(params).success
          )
            return tool.execute(call, params, update, context, signal);
          await lifecycle.check(signal);
          // Provider call IDs may change on retry. Suppress only calls from
          // the interrupted run, never intentional repeats within a live run.
          const key = sha256(canonicalJson([tool.name, params]));
          const file =
            fileMutations.has(tool.name) &&
            typeof params === "object" &&
            params !== null &&
            "path" in params &&
            typeof params.path === "string"
              ? fileKey(params.path)
              : undefined;
          const prior = replay.get(key) ?? (file && replay.get(file));
          if (prior && prior.key === key) {
            if (prior.text == null) throw new Error(uncertain);
            // The original result belongs in history, not as fresh evidence
            // about a workspace that may have changed since the interruption.
            return {
              isError:
                hookedRead ||
                tool.name === "mars_execute" ||
                tool.name === "mars_verify",
              content: [
                {
                  type: "text",
                  text: "Already completed before interruption. Not run again; the current state has not been verified.",
                },
              ],
            };
          }
          const step = await persist("mars.step", {
            key,
            name: tool.name,
            call,
            ...(file ? { file } : {}),
          });
          let result: Awaited<ReturnType<CustomTool["execute"]>> & {
            [patchPaths]?: ReadonlySet<string>;
          };
          try {
            result = await tool.execute(call, params, update, context, signal);
          } catch (error) {
            await persist("mars.receipt", { step, text: null });
            throw error;
          }
          const text = result.isError
            ? null
            : result.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("");
          const paths = result[patchPaths];
          const files = paths?.size ? Array.from(paths, fileKey) : undefined;
          await persist("mars.receipt", {
            step,
            text: text === null ? null : lifecycle.redactOutput(text),
            ...(files ? { files } : {}),
          });
          if (files) for (const path of files) replay.delete(path);
          if (file && text !== null) replay.delete(file);
          return result;
        },
      };
    },
  };
}
