import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdtemp,
  realpath,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { isInsideOrEqual } from "@mars/contracts/path-containment";
import { ensurePrivateStateDirectory } from "@mars/contracts/private-state";
import { DEFAULT_WORKSPACE_LIMITS } from "@mars/workspaces";

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await exec(
    "git",
    ["-c", "core.fsmonitor=false", ...args],
    {
      cwd,
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_REPLACE_OBJECTS: "1",
      },
    },
  );
  return stdout.replace(/\r?\n$/, "");
}

// Bound checkout itself, before the workspace provider applies its own limits.
async function checkTree(repo: string, base: string) {
  const limits = DEFAULT_WORKSPACE_LIMITS;
  const tree = await git(repo, "ls-tree", "-rlz", base);
  let bytes = 0;
  let files = 0;
  for (const entry of tree.split("\0")) {
    if (!entry) continue;
    const size = /^100(?:644|755) blob [a-f0-9]+ +(\d+)\t/.exec(entry)?.[1];
    if (!size) throw new Error("Only regular files are supported.");
    bytes += Number(size);
    if (
      ++files > limits.maxFiles ||
      Number(size) > limits.maxFileBytes ||
      bytes > limits.maxTotalBytes
    )
      throw new Error("Git tree exceeds workspace limits.");
  }
}

/**
 * Only rev-parse runs against the user's checkout. Borrow objects read-only,
 * not refs, hooks, filters, config or worktree registrations. Agents never
 * see the linked worktrees: these are inputs to the private-copy provider.
 */
export async function openWorktreeBatch(sourceRoot: string) {
  const source = await realpath(sourceRoot);
  const temp = await realpath(tmpdir());
  if (
    isInsideOrEqual(source, temp) ||
    (await realpath(await git(source, "rev-parse", "--show-toplevel"))) !==
      source
  )
    throw new Error(
      "Expected a repository root separate from temporary storage.",
    );
  const base = await git(source, "rev-parse", "--verify", "HEAD^{commit}");
  const objects = await git(
    source,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "objects",
  );
  if (
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base) ||
    !isAbsolute(objects) ||
    /[\r\n]/.test(objects)
  )
    throw new Error("Invalid Git baseline.");

  const root = await mkdtemp(join(temp, "mars-parallel-"));
  const repo = join(root, "repo.git");
  try {
    if (!(await ensurePrivateStateDirectory(root)))
      throw new Error("Unsafe temporary directory.");
    await git(
      root,
      "init",
      "--bare",
      "--template=",
      `--object-format=${base.length === 40 ? "sha1" : "sha256"}`,
      repo,
    );
    await writeFile(join(repo, "objects/info/alternates"), `${objects}\n`, {
      flag: "wx",
    });
    await checkTree(repo, base);
  } catch (error) {
    await rm(repo, { recursive: true, force: true });
    await rmdir(root);
    throw error;
  }

  return {
    base,
    root,
    async checkout() {
      const id = randomUUID();
      const path = join(root, id);
      await git(repo, "worktree", "add", "--detach", path, base);
      const identity = await lstat(path);
      return {
        path,
        async remove() {
          const current = await lstat(path);
          if (
            !current.isDirectory() ||
            current.ino !== identity.ino ||
            current.dev !== identity.dev ||
            (await realpath(path)) !== path ||
            resolve(await git(path, "rev-parse", "--absolute-git-dir")) !==
              join(repo, "worktrees", id) ||
            (await git(path, "rev-parse", "--abbrev-ref", "HEAD")) !== "HEAD" ||
            (await git(path, "rev-parse", "HEAD")) !== base ||
            /(?:^|\0)(?:[a-z]|S) /.test(
              await git(path, "ls-files", "-v", "-z"),
            ) ||
            (await git(
              path,
              "status",
              "--porcelain=v1",
              "-z",
              "--ignored",
              "--untracked-files=all",
            ))
          )
            throw new Error("Worktree ownership or contents changed.");
          await git(repo, "worktree", "remove", path);
        },
      };
    },
    async close() {
      // Never recursively delete the run root or a checkout, including
      // partial checkouts. Leave their Git metadata usable on any doubt.
      const list = await git(repo, "worktree", "list", "--porcelain", "-z");
      const gitPath =
        process.platform === "win32" ? repo.replaceAll("\\", "/") : repo;
      if (list !== `worktree ${gitPath}\0bare\0\0`) return root;
      await rm(repo, { recursive: true });
      await rmdir(root);
      return null;
    },
  };
}
