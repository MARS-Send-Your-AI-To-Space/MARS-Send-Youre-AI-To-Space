import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import shellManifest from "../package.json" with { type: "json" };
import { buildShell, desktopBuildId } from "../scripts/build";
import { buildLabel, desktopVersion } from "../src/shared/build-info";

test("source archives and repositories without a commit keep the version with a local build label", async () => {
  const repo = await mkdtemp(join(tmpdir(), "mars-local-"));
  try {
    expect(desktopVersion).toBe(shellManifest.version);
    expect(buildLabel(desktopBuildId(repo))).toBe("Local build");
    execFileSync("git", ["init", "--quiet"], { cwd: repo });
    expect(buildLabel(desktopBuildId(repo))).toBe("Local build");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("desktop bundles share the short ID of the checked-out source", async () => {
  const repo = resolve(import.meta.dir, "../../..");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
  const output = await mkdtemp(join(tmpdir(), "mars-build-info-"));
  try {
    const id = await buildShell(output);
    expect(id).toBe(commit.slice(0, 8));
    expect(buildLabel(id)).toBe(`Build ${id}`);
    for (const name of ["main.cjs", "renderer/renderer.js"]) {
      const code = await readFile(join(output, name), "utf8");
      expect(code).toContain(JSON.stringify(id));
      expect(code).toContain(JSON.stringify(shellManifest.version));
      expect(code).not.toContain(commit);
      expect(code).not.toContain("__MARS_BUILD_ID__");
    }
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
