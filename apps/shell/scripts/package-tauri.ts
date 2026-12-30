import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const TAURI_CLI = "@tauri-apps/cli@2.13.1";
export const BINARY = "mars-shell-tauri";

const shell = resolve(import.meta.dir, "..");
const tauri = join(shell, "src-tauri");
const target = join(tauri, "target");
const release = join(target, "release");
const bundles = join(release, "bundle");

export function bundleConfig(
  platform: NodeJS.Platform,
  payload?: string,
  installer: "nsis" | "msi" = "nsis",
) {
  const bundle = {
    active: true,
    category: "DeveloperTool",
    shortDescription: "MARS desktop workbench",
    icon: ["32x32.png", "128x128.png", "128x128@2x.png", "icon.png", "icon.ico"]
      // Tauri resolves bundle paths from src-tauri and expects forward slashes.
      .map((name) => `target/tauri-icons/${name}`),
  };
  // The keychain links libdbus, which Tauri does not list on its own.
  if (platform !== "win32")
    return {
      bundle: { ...bundle, linux: { deb: { depends: ["libdbus-1-3"] } } },
    };
  if (!payload) throw new Error("Windows bundles need a workbench payload.");
  return {
    // Electron owns the MARS uninstall entry and Start menu shortcut.
    productName: installer === "msi" ? "MARS Rust Machine" : "MARS Rust",
    bundle: {
      ...bundle,
      // The app looks for the workbench beside its executable.
      resources: {
        [`${relative(tauri, payload).split(sep).join("/")}/`]: "workbench/",
      },
      windows: {
        nsis: { installMode: "currentUser" },
      },
    },
  };
}

/** Copies a staged Windows workbench without the junctions installers cannot carry. */
export async function stageWindowsPayload(
  workbench: string,
  destination: string,
) {
  const source = resolve(workbench);
  const links: { path: string; target: string }[] = JSON.parse(
    await readFile(join(source, "junctions.json"), "utf8"),
  );
  const skipped = new Set(links.map((link) => join(source, link.path)));
  await rm(destination, { recursive: true, force: true });
  await cp(source, destination, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (path) => !skipped.has(resolve(path)),
  });
  // Make workspace modules ordinary installer-owned files. No elevated
  // scripts or out-of-transaction junction changes on uninstall or rollback.
  for (const { path, target } of links) {
    for (const entry of [path, target]) {
      const local = relative(destination, resolve(destination, entry));
      if (
        !local ||
        isAbsolute(local) ||
        local === ".." ||
        local.startsWith(`..${sep}`)
      )
        throw new Error("Workspace link escapes the Windows payload.");
    }
    await cp(join(destination, target), join(destination, path), {
      recursive: true,
      verbatimSymlinks: true,
    });
  }
  // The bundled desktop service resolves native modules beside Bun, not
  // relative to node_modules. Keep one copy for both service and workbench.
  const native = join(
    destination,
    "node_modules",
    "@oh-my-pi",
    "pi-natives-win32-x64",
  );
  const addons = (await readdir(native)).filter(
    (name) => name.startsWith("pi_natives.") && name.endsWith(".node"),
  );
  if (!addons.length) throw new Error("Missing Windows pi_natives addon.");
  for (const name of addons)
    await rename(join(native, name), join(destination, name));
  await rm(join(destination, "junctions.json"));
  await rm(join(destination, "windows-junctions.ts"));
  for (const name of await readdir(destination, { recursive: true }))
    if ((await lstat(join(destination, name))).isSymbolicLink())
      throw new Error(`Unlisted link in the Windows payload: ${name}`);
}

async function copyWorkbench(workbench: string, destination: string) {
  await rm(destination, { recursive: true, force: true });
  await cp(workbench, destination, {
    recursive: true,
    verbatimSymlinks: true,
  });
}

async function regularFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await regularFiles(path)));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

/**
 * Adds the workbench to an unpacked Tauri .deb. The executable moves next to it
 * under /usr/lib/MARS; /usr/bin keeps a link, which current_exe() resolves.
 */
export async function addWorkbenchToDeb(root: string, workbench: string) {
  const lib = join(root, "usr", "lib", "MARS");
  const command = join(root, "usr", "bin", BINARY);
  await mkdir(lib, { recursive: true });
  await rename(command, join(lib, BINARY));
  await symlink(`../lib/MARS/${BINARY}`, command);
  await copyWorkbench(workbench, join(lib, "workbench"));

  let bytes = 0;
  const sums: string[] = [];
  for (const file of (await regularFiles(join(root, "usr"))).sort()) {
    const content = await readFile(file);
    bytes += content.byteLength;
    sums.push(
      `${createHash("md5").update(content).digest("hex")}  ${relative(root, file)}\n`,
    );
  }
  await writeFile(join(root, "DEBIAN", "md5sums"), sums.join(""));
  const control = join(root, "DEBIAN", "control");
  await writeFile(
    control,
    (await readFile(control, "utf8")).replace(
      /^Installed-Size: .*$/m,
      `Installed-Size: ${Math.ceil(bytes / 1024)}`,
    ),
  );
}

/** AppImage libraries resolve relative to the executable, so it stays put. */
export async function addWorkbenchToAppDir(appDir: string, workbench: string) {
  await copyWorkbench(workbench, join(appDir, "usr", "bin", "workbench"));
}

function run(
  program: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
) {
  execFileSync(program, args, {
    cwd: options.cwd ?? shell,
    env: { ...process.env, CARGO_TARGET_DIR: target, ...options.env },
    stdio: "inherit",
  });
}

function tauriCli(args: string[]) {
  run(process.execPath, ["x", "--package", TAURI_CLI, "tauri", ...args]);
}

function smoke(workbench: string) {
  run(process.execPath, ["scripts/package.ts", "--smoke-installed", workbench]);
}

async function onlyFile(directory: string, extension: string) {
  const found = (await readdir(directory)).filter((name) =>
    name.endsWith(extension),
  );
  const name = found[0];
  if (found.length !== 1 || !name)
    throw new Error(`Expected one ${extension} file in ${directory}.`);
  return join(directory, name);
}

async function packageLinux(extra: string[], scratch: string) {
  tauriCli([
    "build",
    "--bundles",
    "deb,appimage",
    "--config",
    JSON.stringify(bundleConfig("linux")),
    ...extra,
    "--",
    "--locked",
  ]);
  const workbench = join(release, "workbench");

  const deb = await onlyFile(join(bundles, "deb"), ".deb");
  const root = join(scratch, "deb");
  run("dpkg-deb", ["-R", deb, root]);
  await addWorkbenchToDeb(root, workbench);
  run("chmod", ["-R", "a+rX,go-w", root]);
  run("dpkg-deb", ["--root-owner-group", "-Zgzip", "--build", root, deb]);
  const installed = join(scratch, "installed");
  run("dpkg-deb", ["-x", deb, installed]);
  smoke(join(installed, "usr", "lib", "MARS", "workbench"));

  const appImages = join(bundles, "appimage");
  const appImage = await onlyFile(appImages, ".AppImage");
  const appDir = join(appImages, "MARS.AppDir");
  await addWorkbenchToAppDir(appDir, workbench);
  run(
    // Tauri leaves the tool it packed the AppDir with next to it.
    join(appImages, "tools", "linuxdeploy-plugin-appimage.AppImage"),
    ["--appdir", appDir],
    {
      cwd: appImages,
      env: {
        APPIMAGE_EXTRACT_AND_RUN: "1",
        ARCH: process.arch === "arm64" ? "aarch64" : "x86_64",
        LDAI_OUTPUT: appImage,
        OUTPUT: appImage,
      },
    },
  );
  run(appImage, ["--appimage-extract"], { cwd: scratch });
  smoke(join(scratch, "squashfs-root", "usr", "bin", "workbench"));
  console.log(`Built ${deb}\nBuilt ${appImage}`);
}

async function packageWindows(extra: string[], scratch: string) {
  const payload = join(target, "tauri-windows-payload", "workbench");
  // tauri-build copies declared resources, so declare them only when bundling.
  tauriCli([
    "build",
    "--no-bundle",
    "--config",
    JSON.stringify({ bundle: { icon: bundleConfig("linux").bundle.icon } }),
    ...extra,
    "--",
    "--locked",
  ]);
  const workbench = join(release, "workbench");
  await stageWindowsPayload(workbench, payload);
  smoke(payload);
  const source = join(scratch, "source");
  const state = join(scratch, "state");
  await mkdir(source);
  await mkdir(state);
  // Exercise the pre-launch service too; the workbench RPC probe skips it.
  const response = execFileSync(
    join(payload, "bun.exe"),
    [
      "--no-env-file",
      "desktop-service.js",
      "verification-runtime",
      join(state, "connection.json"),
      source,
      scratch,
    ],
    {
      cwd: payload,
      input: JSON.stringify({ state, demo: true, example: false }),
      encoding: "utf8",
      timeout: 20_000,
    },
  );
  JSON.parse(response);
  for (const installer of ["nsis", "msi"] as const) {
    tauriCli([
      "bundle",
      "--bundles",
      installer,
      ...extra,
      "--config",
      JSON.stringify(bundleConfig("win32", payload, installer)),
    ]);
  }
  console.log(`Built MARS installers in ${bundles}`);
}

export function checkPackageArgs(args: string[]) {
  // The staged runtime is native to this host and Cargo stages it for release.
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] !== "--config" || !args[i + 1] || args[i + 1]?.startsWith("-"))
      throw new Error(
        "Packaging supports only --config <file-or-json> for native release builds.",
      );
  }
}

if (import.meta.main) {
  if (process.platform !== "linux" && process.platform !== "win32")
    throw new Error(
      "Run on Linux or Windows; macOS uses package:tauri:mac instead.",
    );
  const expected = (
    await readFile(join(shell, "../../.bun-version"), "utf8")
  ).trim();
  if (Bun.version !== expected)
    throw new Error(`Use Bun ${expected} to package MARS.`);
  const extra = process.argv.slice(2);
  checkPackageArgs(extra);

  await rm(bundles, { recursive: true, force: true });
  // Cargo only restages the workbench when the build script runs again.
  run("cargo", [
    "clean",
    "--release",
    "--package",
    BINARY,
    "--manifest-path",
    join(tauri, "Cargo.toml"),
  ]);
  tauriCli([
    "icon",
    join(shell, "assets", "mars.png"),
    "--output",
    join(target, "tauri-icons"),
  ]);
  const scratch = await mkdtemp(join(tmpdir(), "mars-tauri-"));
  try {
    if (process.platform === "win32") await packageWindows(extra, scratch);
    else await packageLinux(extra, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
