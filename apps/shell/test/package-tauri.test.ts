import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  addWorkbenchToAppDir,
  addWorkbenchToDeb,
  BINARY,
  bundleConfig,
  stageWindowsPayload,
} from "../scripts/package-tauri";

const shell = resolve(import.meta.dir, "..");
const tauri = join(shell, "src-tauri");

async function fixture(run: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mars-tauri-")));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function write(path: string, content = path) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function windowsWorkbench(root: string) {
  const workbench = join(root, "workbench");
  const link = join("node_modules", "@mars", "contracts");
  await write(join(workbench, "bun.exe"), "bun");
  await write(join(workbench, "packages", "contracts", "index.ts"), "source");
  await write(
    join(workbench, "junctions.json"),
    JSON.stringify([{ path: link, target: join("packages", "contracts") }]),
  );
  await copyFile(
    join(shell, "scripts", "windows-junctions.ts"),
    join(workbench, "windows-junctions.ts"),
  );
  await mkdir(dirname(join(workbench, link)), { recursive: true });
  await symlink(
    join(workbench, "packages", "contracts"),
    join(workbench, link),
    "junction",
  );
  return { workbench, link };
}

test("the Windows payload drops junctions and can recreate them once installed", () =>
  fixture(async (root) => {
    const { workbench, link } = await windowsWorkbench(root);
    const payload = join(root, "payload");
    await stageWindowsPayload(workbench, payload);

    await expect(lstat(join(payload, link))).rejects.toThrow();
    expect(
      await Bun.file(join(payload, dirname(link), ".mars-junctions")).exists(),
    ).toBe(true);
    expect(await readFile(join(payload, "bun.exe"), "utf8")).toBe("bun");
    // Staging must not disturb the build's own working copy.
    expect((await lstat(join(workbench, link))).isSymbolicLink()).toBe(true);

    const installed = join(root, "installed");
    await stageWindowsPayload(workbench, installed);
    const junctions = (...args: string[]) =>
      execFileSync(process.execPath, [
        "--no-env-file",
        join(installed, "windows-junctions.ts"),
        ...args,
      ]);
    junctions();
    expect(await readFile(join(installed, link, "index.ts"), "utf8")).toBe(
      "source",
    );
    expect(await realpath(join(installed, link))).toBe(
      join(installed, "packages", "contracts"),
    );
    junctions("--remove");
    await expect(lstat(join(installed, link))).rejects.toThrow();
  }));

test("the Windows payload rejects a link the installer would not recreate", () =>
  fixture(async (root) => {
    const { workbench } = await windowsWorkbench(root);
    await symlink(
      join(workbench, "packages"),
      join(workbench, "stray"),
      "junction",
    );
    await expect(
      stageWindowsPayload(workbench, join(root, "payload")),
    ).rejects.toThrow("Unlisted link");
  }));

test("Windows installers place the workbench where the executable looks for it", async () => {
  const payload = join(tauri, "target", "tauri-windows-payload", "workbench");
  const config = bundleConfig("win32", payload);
  expect(config.productName).toBe("MARS Rust");
  const { bundle } = config;
  expect(bundle).toMatchObject({
    resources: {
      "target/tauri-windows-payload/workbench/": "workbench/",
    },
  });
  if (!("windows" in bundle)) throw new Error("Missing Windows bundle config.");
  const { nsis, wix } = bundle.windows;
  const hooks = await readFile(join(tauri, nsis.installerHooks), "utf8");
  for (const hook of ["PREINSTALL", "POSTINSTALL", "PREUNINSTALL"])
    expect(hooks).toContain(`!macro NSIS_HOOK_${hook}`);
  expect(hooks).toContain("$INSTDIR\\workbench\\bun.exe");
  expect(hooks).toContain("$INSTDIR\\workbench\\windows-junctions.ts");
  const fragment = await readFile(
    join(tauri, wix.fragmentPaths[0] ?? ""),
    "utf8",
  );
  for (const component of wix.componentRefs)
    expect(fragment).toContain(`<Component Id="${component}"`);
  expect(fragment).toContain("[INSTALLDIR]workbench\\bun.exe");
  expect(fragment).toContain("[INSTALLDIR]workbench\\windows-junctions.ts");
  expect(() => bundleConfig("win32")).toThrow("payload");
});

test("Linux bundles declare no Tauri resources", () => {
  expect(bundleConfig("linux").bundle).not.toHaveProperty("resources");
});

test.skipIf(process.platform === "win32")(
  "Linux packages keep the workbench and its links beside the real executable",
  () =>
    fixture(async (root) => {
      const workbench = join(root, "workbench");
      await write(join(workbench, "bun"), "bun");
      await symlink("bun", join(workbench, "addon.node"));

      const deb = join(root, "deb");
      await write(join(deb, "usr", "bin", BINARY), "app");
      await write(
        join(deb, "DEBIAN", "control"),
        "Package: mars\nInstalled-Size: 1\n",
      );
      await addWorkbenchToDeb(deb, workbench);
      const executable = await realpath(join(deb, "usr", "bin", BINARY));
      expect(executable).toBe(join(deb, "usr", "lib", "MARS", BINARY));
      const bundled = join(dirname(executable), "workbench");
      expect(await readFile(join(bundled, "bun"), "utf8")).toBe("bun");
      expect(await readlink(join(bundled, "addon.node"))).toBe("bun");
      expect(await readFile(join(deb, "DEBIAN", "md5sums"), "utf8")).toContain(
        "  usr/lib/MARS/workbench/bun\n",
      );
      expect(await readFile(join(deb, "DEBIAN", "control"), "utf8")).toBe(
        "Package: mars\nInstalled-Size: 1\n",
      );

      const appDir = join(root, "MARS.AppDir");
      await write(join(appDir, "usr", "bin", BINARY), "app");
      await addWorkbenchToAppDir(appDir, workbench);
      expect(
        await readlink(join(appDir, "usr", "bin", "workbench", "addon.node")),
      ).toBe("bun");
    }),
);
