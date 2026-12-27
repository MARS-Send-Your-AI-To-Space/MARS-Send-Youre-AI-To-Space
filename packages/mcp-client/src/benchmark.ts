import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStatefulMcpServer } from "./__fixtures__/stateful-http";
import {
  createHostMcpControlPlane,
  defaultRequestContext,
  type McpServerConfig,
} from "./index";

const owner = "benchmark";
const ctx = defaultRequestContext(owner, "local");
const root = await mkdtemp(join(tmpdir(), "mars-mcp-bench-"));
const servers = Array.from({ length: 4 }, () =>
  startStatefulMcpServer(["ping"], undefined, undefined, () => Bun.sleep(20)),
);

try {
  const stateDir = join(root, "state");
  await mkdir(stateDir);
  const cp = await createHostMcpControlPlane({
    stateDir,
    workspaceRoots: [],
    approvers: [
      { approver_id: owner, owner_id: owner, project_ids: ["local"] },
    ],
  });
  try {
    const ids: string[] = [];
    for (const [index, server] of servers.entries()) {
      const id = `bench-${index}`;
      ids.push(id);
      const config: McpServerConfig = {
        schema_version: 1,
        registered_at: new Date().toISOString(),
        id,
        transport: { type: "streamable-http", url: server.server.url.href },
        credential_bindings: [],
        permissions: [
          { capability: "network.connect", resource: server.server.url.origin },
          { capability: "tool.invoke", resource: "ping" },
        ],
      };
      await cp.registry.upsert(config);
      const evidence = await cp.probe.observeServer(ctx, config);
      const review = await cp.admin.submitCandidate(ctx, {
        evidence,
        permissions: config.permissions,
        credential_bindings: config.credential_bindings,
      });
      await cp.admin.approve(ctx, {
        review_id: review.review_id,
        expected_revision: review.revision,
        proof: cp.signHostProof({
          review_id: review.review_id,
          review_revision: review.revision,
          binding_sha256: review.binding_sha256,
          scope: review.scope,
          decision: "approve",
          expires_at: review.expires_at,
          approver_id: owner,
        }),
      });
    }
    for (const parallel of [false, true]) {
      const samples: number[] = [];
      const count = () =>
        servers.reduce(
          (total, server) => total + server.initializedNotifications,
          0,
        );
      const initial = count();
      for (let run = 0; run < 5; run++) {
        const start = performance.now();
        if (parallel) {
          for (const result of await cp.loader.admitServers(ctx, ids)) {
            if (result.status === "rejected") throw result.reason;
          }
        } else {
          for (const id of ids) await cp.loader.admitServer(ctx, id);
        }
        samples.push(performance.now() - start);
        await cp.loader.closeAll();
      }
      samples.sort((a, b) => a - b);
      console.log(
        `${parallel ? "Parallel" : "Serial"} cold admission: ${samples[2]?.toFixed(1)} ms median, ${(count() - initial) / samples.length} sessions/run`,
      );
    }
  } finally {
    await cp.loader.closeAll();
  }
} finally {
  for (const server of servers) server.server.stop(true);
  await rm(root, { recursive: true, force: true });
}
