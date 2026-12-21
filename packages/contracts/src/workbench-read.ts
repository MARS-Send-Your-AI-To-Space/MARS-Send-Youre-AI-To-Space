import { z } from "zod";
import { TaskStatusSchema } from "./core";
import { containsSecretToken } from "./secret-shapes";
import { HostCheckSummarySchema } from "./verification";

const count = z.number().int().nonnegative();
const id = z.string().min(1).max(256);
export const VERIFICATION_SANDBOX_SETUP =
  "Use Project → Set Up Verification Sandbox…";
export const WorkbenchUsageSchema = z
  .object({
    input_tokens: count,
    output_tokens: count,
    cost_usd: z.number().finite().nonnegative().nullable(),
  })
  .strict();
export const WorkbenchGraphSchema = z
  .object({
    state: z.enum([
      "not_built",
      "building",
      "ready",
      "stale",
      "unavailable",
      "failed",
    ]),
    revision: id.nullable(),
    built_at: z.string().datetime().nullable(),
    isolation: z.enum(["process_env", "os_wrapper"]).nullable(),
  })
  .strict();
export const WorkbenchVaultSchema = z
  .object({
    pending_proposals: count,
    last_export_at: z.string().datetime().nullable(),
  })
  .strict();
export const WorkbenchProviderSchema = z
  .object({
    id,
    kind: z.enum(["local", "omniroute", "direct"]),
    health: z.enum(["unknown", "available", "unavailable"]),
    catalog_stale: z.boolean(),
    policy_owner: z.literal("mars"),
  })
  .strict();
export const WorkbenchPaidModelSchema = z
  .object({
    model_id: id,
    provider_id: id,
    input_per_million_usd: z.number().finite().nonnegative().nullable(),
    output_per_million_usd: z.number().finite().nonnegative().nullable(),
  })
  .strict();
export const WorkbenchDescribeFields = {
  verification_readiness: z
    .object({
      status: z.enum(["ready", "unavailable"]),
      reason: z.string().min(1).max(1024),
      setup: z.string().min(1).max(1024).optional(),
    })
    .strict()
    .optional(),
  connectors: z.array(z.never()).max(0).optional(),
  image: z
    .object({ digest: z.string().regex(/^sha256:[a-f0-9]{64}$/) })
    .strict()
    .nullable()
    .optional(),
  conventions: z
    .object({ instructions: count, hooks: count, commands: count })
    .strict()
    .optional(),
  policy: z
    .object({ allow_paid: z.boolean(), allow_screen_capture: z.boolean() })
    .strict()
    .optional(),
  graph: WorkbenchGraphSchema.nullable().optional(),
  vault: WorkbenchVaultSchema.nullable().optional(),
  providers: z.array(WorkbenchProviderSchema).max(1000).optional(),
  /** Credential-free, host-configured token rates for explicit paid-model consent. */
  paid_models: z.array(WorkbenchPaidModelSchema).max(1000).optional(),
  /** Host-defined checks a client may select at Start, by id only. */
  checks: z.array(HostCheckSummarySchema).max(64).optional(),
};
export const MAX_RENAME_SITES = 4096;
const RenameSiteSchema = z
  .object({
    target: z.string().min(1).max(512),
    file: count.max(79),
    line: count.positive(),
    column: count.positive(),
    kind: z.enum([
      "definition",
      "call",
      "import",
      "export",
      "reference",
      "jsx",
      "shorthand",
    ]),
  })
  .strict();
export type RenameSite = z.infer<typeof RenameSiteSchema>;

export const MAX_CONTEXT_AGENTS = 32;
const agentId = z
  .string()
  .max(64)
  .regex(/^[a-zA-Z0-9_-]+$/)
  .refine((value) => !containsSecretToken(value));
export const WorkbenchAgentSchema = z
  .object({
    id: agentId,
    parent_id: agentId.nullable(),
    role: z
      .string()
      .max(32)
      .regex(/^[a-z][a-z0-9 -]*$/)
      .refine((value) => !containsSecretToken(value)),
    status: z
      .union([TaskStatusSchema, z.enum(["active", "expired"])])
      .optional(),
  })
  .strict();
export type WorkbenchAgent = z.infer<typeof WorkbenchAgentSchema>;

export const WorkbenchInspectFields = {
  /** Bounded, read-only launch provenance and revision-fenced code relationships. */
  context_map: z
    .object({
      agents: z.array(WorkbenchAgentSchema).max(MAX_CONTEXT_AGENTS).optional(),
      memory: z
        .object({
          revision: count,
          text: z.string().max(16_384),
          omitted_entries: count,
        })
        .strict()
        .nullable(),
      graph: z
        .object({
          state: z.enum(["ready", "not_built", "stale", "unavailable"]),
          revision: z.string().max(1024).nullable(),
          /** Only the local display index guarantees directed call edges. */
          typescript_files: count.max(80).optional(),
          javascript_files: count.max(80).optional(),
          python_files: count.max(80).optional(),
          go_files: count.max(80).optional(),
          /** One-based positions, including repeated uses hidden by edge deduplication. */
          rename: z
            .object({
              files: z.array(z.string().max(1024)).max(80),
              sites: z.array(RenameSiteSchema).max(MAX_RENAME_SITES),
            })
            .strict()
            .optional(),
          nodes: z
            .array(
              z
                .object({
                  id: z.string().max(512),
                  label: z.string().max(512),
                  kind: z.enum(["file", "symbol", "other"]),
                  source_file: z.string().max(1024).nullable(),
                  line: count.positive().optional(),
                })
                .strict(),
            )
            .max(180),
          edges: z
            .array(
              z
                .object({
                  source: z.string().max(512),
                  target: z.string().max(512),
                  relation: z.string().max(64),
                  confidence: z.enum(["EXTRACTED", "INFERRED", "AMBIGUOUS"]),
                  line: count.positive().optional(),
                })
                .strict(),
            )
            .max(360),
          truncated: z.boolean(),
        })
        .strict(),
    })
    .strict()
    .nullable()
    .optional(),
  model_tier: z.enum(["free", "paid", "local"]).nullable().optional(),
  usage_totals: WorkbenchUsageSchema.optional(),
  pinned: z
    .array(
      z
        .object({
          path: z.string().min(1).max(4096),
          bytes: count,
          trust: z.literal("untrusted"),
        })
        .strict(),
    )
    .max(1000)
    .optional(),
  context_rows: z
    .array(
      z
        .object({
          source: z.string().min(1).max(256),
          tokens: count.nullable(),
          cost_usd: z.number().finite().nonnegative().nullable(),
          remedy: z.string().min(1).max(1024),
        })
        .strict(),
    )
    .max(1000)
    .optional(),
};
export const MAX_JOURNAL_ENTRY_IDS = 100;
export const JournalEntryIdsSchema = z.array(id).max(MAX_JOURNAL_ENTRY_IDS);
export const JournalResultSchema = z
  .array(
    z
      .object({
        entry_id: id,
        kind: z.enum([
          "user",
          "assistant",
          "reasoning",
          "tool_result",
          "compaction",
          "not_found",
        ]),
        text: z.string().max(128 * 1024),
        usage: WorkbenchUsageSchema.optional(),
      })
      .strict(),
  )
  .max(MAX_JOURNAL_ENTRY_IDS * 2);
export type JournalResult = z.infer<typeof JournalResultSchema>;
