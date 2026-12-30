import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { serialize } from "node:v8";
import { z } from "zod";
import { isSafeDockerWorkspacePath } from "../../../packages/workspaces/src/docker-host";
import { resolveDockerHost } from "../src/main/docker-host";
import { resolveDockerPath } from "../src/main/docker-path";
import {
  dockerImageInspector,
  dockerPullOptions,
  ensureDockerImage,
  findInstalledDockerImage,
} from "../src/main/docker-setup";
import {
  attachProjectDependencies,
  detectProjectDependencies,
  findInstalledDependencies,
  installProjectDependencies,
  PROJECT_VERIFICATION_IMAGES,
  projectChecksFile,
  readProjectChecks,
  removeProjectChecks,
  saveProjectChecks,
} from "../src/main/project-verification";
import {
  seedVerificationExample,
  VERIFICATION_IMAGES,
} from "../src/main/verification-example";

const flags = { demo: z.boolean(), example: z.boolean() };
const token = z.string().regex(/^[a-f0-9]{64}$/);
const Input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("info") }).strict(),
  z.object({ action: z.literal("remove") }).strict(),
  z.object({ action: z.literal("prepare"), file: z.string() }).strict(),
  z
    .object({
      action: z.literal("save"),
      file: z.string(),
      token,
      selected: z.array(z.string()).min(1),
    })
    .strict(),
  z.object({ action: z.literal("dependencies"), token }).strict(),
  z
    .object({
      action: z.literal("attach-dependencies"),
      token,
      digest: token,
      mountDir: z.string(),
    })
    .strict(),
  z.object({ action: z.literal("probe"), ...flags }).strict(),
  z.object({ action: z.literal("pull"), ...flags }).strict(),
]);

function fingerprint(value: unknown) {
  return createHash("sha256").update(serialize(value)).digest("hex");
}

async function canonicalWorkspacePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path)
      throw error;
    return join(await canonicalWorkspacePath(parent), basename(path));
  }
}

async function docker() {
  const path = resolveDockerPath();
  return { path, host: await resolveDockerHost(path) };
}

function execute(
  path: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
) {
  return new Promise<{ ok: boolean; output: string }>((resolve) => {
    execFile(
      path,
      args,
      { env, timeout, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          output: [stdout, stderr].filter(Boolean).join("\n"),
        });
      },
    );
  });
}

const images = (project: { demo: boolean; example: boolean }) =>
  project.demo || project.example
    ? VERIFICATION_IMAGES
    : PROJECT_VERIFICATION_IMAGES;

function probeEnv(host: string | undefined) {
  return {
    PATH: process.env.PATH,
    HOME: "/nonexistent",
    ...(host ? { DOCKER_HOST: host } : {}),
  };
}

export async function verificationRuntime(
  input: unknown,
  profile: string,
  source: string,
) {
  const project = z
    .object({ state: z.string(), ...flags })
    .strict()
    .parse(input);
  const checksFile = project.example
    ? join(profile, "verification-host", "checks.json")
    : await projectChecksFile(join(profile, "project-verification"), source);
  const { path, host } = await docker();
  const candidates = images(project);
  const safe = isSafeDockerWorkspacePath(
    await canonicalWorkspacePath(join(project.state, "workspaces")),
  );
  const image =
    safe && (project.example || project.demo || checksFile)
      ? ((await findInstalledDockerImage(
          candidates,
          dockerImageInspector(path, host),
        )) ?? candidates[0].reference)
      : undefined;
  return {
    ...(checksFile ? { checksFile } : {}),
    ...(path ? { dockerPath: path } : {}),
    ...(host ? { dockerHost: host } : {}),
    ...(image ? { image } : {}),
    ...(!safe
      ? {
          verificationUnavailableReason:
            "The private workspace path contains characters that Docker mounts do not support",
        }
      : {}),
    ...(project.example ? { verifiedExportsOnly: true } : {}),
  };
}

export async function verificationCall(
  input: unknown,
  profile: string,
  source: string,
) {
  const request = Input.parse(input);
  const root = join(profile, "project-verification");
  switch (request.action) {
    case "info": {
      const checks = Boolean(await projectChecksFile(root, source));
      const proposal = await detectProjectDependencies(source);
      const deps = proposal?.dependencies;
      const dependencies = deps?.declared
        ? {
            token: deps.digest,
            count: deps.count,
            lockfile: deps.lockfile?.name,
            installed: Boolean(
              await findInstalledDependencies(root, source, deps.digest),
            ),
          }
        : null;
      return { checks, dependencies };
    }
    case "remove":
      await removeProjectChecks(root, source);
      return true;
    case "prepare": {
      const proposal = await readProjectChecks(source, request.file);
      return {
        token: fingerprint(proposal),
        checks: proposal.checks.map(({ definition: { id, label, argv } }) => ({
          id,
          label,
          argv,
        })),
      };
    }
    case "save": {
      const proposal = await readProjectChecks(source, request.file);
      if (fingerprint(proposal) !== request.token) return false;
      const dependencies = await detectProjectDependencies(source);
      const installed = dependencies?.dependencies.declared
        ? await findInstalledDependencies(
            root,
            source,
            dependencies.dependencies.digest,
          )
        : undefined;
      await saveProjectChecks(
        root,
        source,
        proposal,
        new Set(request.selected),
        installed ? { dependencies: installed } : {},
      );
      return true;
    }
    case "dependencies": {
      const proposal = await detectProjectDependencies(source);
      if (proposal?.dependencies.digest !== request.token) return false;
      const { path, host } = await docker();
      if (!path) return false;
      const image = await findInstalledDockerImage(
        PROJECT_VERIFICATION_IMAGES,
        dockerImageInspector(path, host),
      );
      if (!image) return false;
      const installed = await installProjectDependencies(
        root,
        source,
        proposal,
        (args) =>
          execute(
            path,
            [...(host ? ["--host", host] : []), ...args],
            probeEnv(host),
            300_000,
          ),
        { image },
      );
      return installed.ok
        ? { digest: installed.digest, mountDir: installed.mountDir }
        : false;
    }
    case "attach-dependencies": {
      const proposal = await detectProjectDependencies(source);
      if (proposal?.dependencies.digest !== request.token) return false;
      await attachProjectDependencies(root, source, {
        digest: request.digest,
        mountDir: request.mountDir,
      });
      return true;
    }
    case "probe": {
      const { path, host } = await docker();
      if (
        !path ||
        !(await execute(path, ["--version"], probeEnv(host), 5000)).ok
      )
        return { status: "missing-cli" };
      if (
        !(
          await execute(
            path,
            ["version", "--format", "{{.Server.Version}}"],
            probeEnv(host),
            5000,
          )
        ).ok
      )
        return { status: "missing-daemon" };
      const candidates = images(request);
      const installed = await findInstalledDockerImage(
        candidates,
        dockerImageInspector(path, host),
      );
      return {
        status: installed ? "present" : "needs-download",
        references: candidates.map(({ reference }) => reference),
      };
    }
    case "pull": {
      const { path, host } = await docker();
      if (!path) return "failed";
      const options = dockerPullOptions(path, host, homedir());
      return ensureDockerImage(
        images(request),
        dockerImageInspector(path, host),
        async (reference) =>
          (
            await execute(
              path,
              [...options.args, "pull", reference],
              options.env,
              600_000,
            )
          ).ok,
        async () => true,
      );
    }
  }
}

export { seedVerificationExample };
