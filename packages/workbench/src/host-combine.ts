import { createHash, randomUUID } from "node:crypto";
import {
  MAX_COMBINED_CHANGES,
  MAX_COMBINED_FILES,
  planChanges,
  type RequestContext,
  type RequiredCheck,
  RequiredCheckSchema,
  type Task,
  type WorkspaceChange,
} from "@mars/contracts";
import { z } from "zod";
import type { WorkbenchHostOptions } from "./host";
import { type LaunchLocation, readLaunchIfPresent } from "./host-launch";
import { WORKBENCH_PRODUCER, workbenchEvent } from "./host-shared";
import {
  freezeRequiredChecks,
  patchSha256,
  RequiredCheckRejected,
  type VerificationHost,
  verifyCandidate,
} from "./host-verification";
import {
  type ChangesResult,
  type CombineParams,
  CombineParamsSchema,
} from "./protocol";
import { MAX_RESPONSE_BYTES, WorkbenchError } from "./server";

const combinedEvent = z.object({
  operation: z.literal("patch.combined"),
  required_checks: z.array(RequiredCheckSchema).max(32),
});

export interface HostJob {
  completion: Promise<void>;
  cancel?: () => void;
}

interface CombinationHost {
  options: WorkbenchHostOptions;
  launchLocation: LaunchLocation;
  verificationHost: VerificationHost;
  assertPublic(
    context: RequestContext,
    taskId: string,
    bytes: Uint8Array,
  ): Promise<void>;
  exclusiveCandidate<T>(taskId: string, run: () => Promise<T>): Promise<T>;
  settleFailedRun(taskId: string): Promise<void>;
  jobs: Map<string, HostJob>;
}

export function taskCombiner(host: CombinationHost) {
  const { store, workspace, canExecute, checks } = host.options;
  const enabled = Boolean(
    workspace.reviewChanges &&
      workspace.prepareCombined &&
      workspace.exportPatch &&
      !host.options.scope.workspace_id,
  );

  async function checksFor(context: RequestContext, task: Task) {
    const launch = await readLaunchIfPresent(host.launchLocation, task);
    if (launch) return launch.required_checks ?? [];
    // A combined task has no model launch. Its own frozen requirements must
    // still follow it if it is later selected as a source.
    for await (const event of store.events(context, task.task_id)) {
      if (
        event.event_type !== "tool.completed" ||
        event.producer !== WORKBENCH_PRODUCER
      )
        continue;
      const bytes = await store.artifacts.get(context, event.payload);
      const parsed = combinedEvent.safeParse(
        JSON.parse(new TextDecoder().decode(bytes)),
      );
      if (parsed.success) return parsed.data.required_checks;
    }
    return [];
  }

  async function read(context: RequestContext, taskId: string) {
    if (!enabled || !workspace.reviewChanges)
      throw new WorkbenchError("unavailable");
    const task = await store.inspect(context, taskId);
    if (task.status !== "completed") throw new WorkbenchError("conflict");
    const ref = await workspace.reopen(context, taskId);
    const { changes, diff, baseline_sha256 } = await workspace.reviewChanges(
      context,
      ref,
    );
    const required = await checksFor(context, task);
    const view: ChangesResult = {
      task_id: taskId,
      revision: ref.revision,
      patch_sha256: patchSha256(diff),
      baseline_sha256,
      changes,
      check_ids: required.flatMap((check) =>
        check.kind === "host_test" ? [check.check_id] : [],
      ),
      file_checks: required.filter((check) => check.kind === "file_content")
        .length,
    };
    const bytes = Buffer.from(JSON.stringify(view));
    if (changes.length > 5000 || bytes.length > MAX_RESPONSE_BYTES)
      throw new WorkbenchError("too_large");
    await host.assertPublic(context, taskId, bytes);
    return { task, view, required };
  }

  async function combine(
    context: RequestContext,
    input: CombineParams,
  ): Promise<Task> {
    const parsed = CombineParamsSchema.safeParse(input);
    if (!parsed.success) throw new WorkbenchError("invalid_request");
    const params = parsed.data;
    const { sources, approvals } = params;
    if (
      !approvals.read ||
      !approvals.write ||
      (approvals.execute && !canExecute)
    )
      throw new WorkbenchError("forbidden");
    if (
      new Set(sources.map((source) => source.task_id)).size !==
        sources.length ||
      sources.some(
        (source) => new Set(source.indexes).size !== source.indexes.length,
      )
    )
      throw new WorkbenchError("invalid_request");
    if (
      sources.reduce((count, source) => count + source.indexes.length, 0) >
      MAX_COMBINED_CHANGES
    )
      throw new WorkbenchError("too_large");
    const selected: WorkspaceChange[] = [];
    const required = new Map<string, RequiredCheck>();
    const tasks: Task[] = [];
    // Keep source restores out until the new baseline and selection are sealed.
    const lock = async (index: number): Promise<Task> => {
      const source = sources[index];
      if (!source)
        return materialize(context, params, tasks, selected, [
          ...required.values(),
        ]);
      return host.exclusiveCandidate(source.task_id, async () => {
        const result = await read(context, source.task_id);
        const { view } = result;
        if (
          view.revision !== source.expected_revision ||
          view.patch_sha256 !== source.expected_patch_sha256 ||
          view.baseline_sha256 !== params.expected_baseline_sha256
        )
          throw new WorkbenchError("conflict");
        for (const i of source.indexes) {
          const edit = view.changes[i];
          if (!edit || edit.kind === "binary")
            throw new WorkbenchError("invalid_request");
          selected.push(edit);
        }
        tasks.push(result.task);
        for (const check of result.required)
          required.set(JSON.stringify(check), check);
        return lock(index + 1);
      });
    };
    return lock(0);
  }

  async function materialize(
    context: RequestContext,
    params: CombineParams,
    tasks: Task[],
    selected: WorkspaceChange[],
    required: RequiredCheck[],
  ) {
    const { files, conflicts } = planChanges(selected);
    if (conflicts.size) throw new WorkbenchError("conflict");
    if (files.size > MAX_COMBINED_FILES) throw new WorkbenchError("too_large");
    const first = tasks[0];
    if (!first || !workspace.prepareCombined || !workspace.exportPatch)
      throw new WorkbenchError("unavailable");
    const inherited = new Set(
      required.flatMap((check) =>
        check.kind === "host_test" ? [check.check_id] : [],
      ),
    );
    const extra = [...new Set(params.check_ids)].filter(
      (id) => !inherited.has(id),
    );
    if (
      (inherited.size || extra.length) &&
      !(params.approvals.execute && canExecute && workspace.runCheck)
    )
      throw new WorkbenchError("forbidden");
    if (required.length + extra.length > 32)
      throw new WorkbenchError("too_large");
    try {
      required.push(
        ...(await freezeRequiredChecks(
          extra.map((check_id) => ({ kind: "host_test", check_id })),
          host.options.loadCurrentChecks
            ? await host.options.loadCurrentChecks().catch(() => [])
            : checks,
          params.approvals.execute,
        )),
      );
    } catch (error) {
      if (error instanceof RequiredCheckRejected)
        throw new WorkbenchError(error.code);
      throw error;
    }
    const id = randomUUID();
    const ref = await workspace.prepareCombined(context, id, {
      baseline_sha256: params.expected_baseline_sha256,
      files,
    });
    const pending = await store.create(context, {
      schema_version: 1,
      task_id: id,
      session_id: id,
      scope: context.scope,
      request: `Combined changes: ${[...files.keys()].join(", ").slice(0, 200)}`,
      acceptance_criteria: tasks.map(
        (task) => `Selected changes from ${task.task_id}`,
      ),
      budget: first.budget,
      status: "pending",
      revision: 0,
      specialist_revision: null,
      artifacts: [],
    });
    const running = await store.update(context, id, pending.revision, {
      status: "running",
    });
    try {
      const exported = await workspace.exportPatch(context, ref);
      if (!exported.files || exported.round_trip.status !== "passed")
        throw new WorkbenchError("patch_round_trip_failed");
      await host.assertPublic(context, id, exported.patch);
      const digest = createHash("sha256").update(exported.patch).digest("hex");
      await store.appendEvent(
        context,
        id,
        workbenchEvent(
          {
            operation: "patch.combined",
            sources: params.sources,
            baseline_sha256: params.expected_baseline_sha256,
            patch_sha256: digest,
            round_trip: exported.round_trip.status,
            required_checks: required,
          },
          id,
        ),
      );
      const controller = new AbortController();
      const finish = async () => {
        await verifyCandidate(
          host.verificationHost,
          running,
          { sessionId: id },
          required,
          "",
          {
            workspace: ref,
            patch_sha256: digest,
            signal: controller.signal,
          },
        );
        return store.update(context, id, running.revision, {
          status: "completed",
        });
      };
      if (!required.length) return await finish();
      // Sandbox checks can outlive an RPC request, just like a normal task.
      const job = finish()
        .then(
          () => undefined,
          () => host.settleFailedRun(id),
        )
        .finally(() => host.jobs.delete(id));
      host.jobs.set(id, { completion: job, cancel: () => controller.abort() });
      return running;
    } catch (error) {
      await host.settleFailedRun(id);
      throw error;
    }
  }
  return {
    enabled,
    changes: async (context: RequestContext, id: string) =>
      (await read(context, id)).view,
    combine,
  };
}
