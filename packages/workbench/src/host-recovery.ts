import {
  type ArtifactRef,
  ArtifactRefSchema,
  EVENT_OPERATIONS,
  type EventEnvelope,
  type RequestContext,
  type Task,
  WorkspaceRefSchema,
} from "@mars/contracts";
import { z } from "zod";
import type { WorkbenchHostOptions } from "./host";
import { type LaunchLocation, readLaunch } from "./host-launch";
import { WORKBENCH_PRODUCER } from "./host-shared";

const completedResult = z.object({
  operation: z.literal(EVENT_OPERATIONS.runtimeResult),
  status: z.literal("completed"),
  checkpoint: z
    .object({
      task_revision: z.number().int().nonnegative(),
      session_id: z.string().min(1),
      workspace: WorkspaceRefSchema,
      answer: ArtifactRefSchema,
    })
    .strict(),
});

export function resultArtifacts(
  task: Task,
  collected: ArtifactRef[],
  answer: ArtifactRef,
) {
  return [
    ...new Map(
      [...task.artifacts, ...collected, answer].map((ref) => [
        ref.artifact_id,
        ref,
      ]),
    ).values(),
  ];
}

/** The only restartable step is local, content-addressed output collection. */
export async function finishInterruptedResult(
  context: RequestContext,
  {
    store,
    workspace,
    collectRecovered,
  }: Pick<WorkbenchHostOptions, "store" | "workspace" | "collectRecovered">,
  location: LaunchLocation,
  task: Task,
  tail: EventEnvelope,
): Promise<ArtifactRef[] | null> {
  if (
    !collectRecovered ||
    tail.producer !== WORKBENCH_PRODUCER ||
    tail.event_type !== "tool.completed"
  )
    return null;
  const bytes = await store.artifacts.get(context, tail.payload);
  const result = completedResult.safeParse(
    JSON.parse(new TextDecoder().decode(bytes)),
  );
  if (!result.success) return null;
  const checkpoint = result.data.checkpoint;
  const binding = await store.upstreamSession(context, task.task_id);
  if (
    checkpoint.task_revision !== task.revision ||
    binding?.session_id !== checkpoint.session_id ||
    checkpoint.answer.media_type !== "text/plain"
  )
    return null;
  const launch = await readLaunch(location, task);
  if (
    launch.required_checks?.length ||
    launch.collaboration ||
    launch.workspace.workspace_id !== checkpoint.workspace.workspace_id ||
    launch.workspace.provider !== checkpoint.workspace.provider
  )
    return null;
  const reopen = async () => {
    const ref = await workspace.reopen(context, task.task_id);
    return ref.workspace_id === checkpoint.workspace.workspace_id &&
      ref.provider === checkpoint.workspace.provider &&
      ref.revision === checkpoint.workspace.revision
      ? ref
      : null;
  };
  const current = await reopen();
  if (!current || (await workspace.cwd(context, current)) !== launch.cwd)
    return null;
  await store.artifacts.get(context, checkpoint.answer);
  const collected = await collectRecovered(context, current);
  if (!(await reopen())) return null;
  return resultArtifacts(task, collected, checkpoint.answer);
}
