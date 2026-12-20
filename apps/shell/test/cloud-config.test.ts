import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildShell } from "../scripts/build";
import {
  launchCloudConfig,
  packageCloudConfig,
} from "../src/main/cloud-config";

const fixture = {
  MARS_PACKAGE_SUPABASE_URL: "https://desktop-fixture.invalid/",
  MARS_PACKAGE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_desktop_fixture",
};

test("unconfigured builds remain offline; malformed packaging inputs fail without echoing values", () => {
  expect(packageCloudConfig({})).toBeUndefined();
  expect(launchCloudConfig({})).toBeUndefined();
  for (const override of [
    { MARS_PACKAGE_SUPABASE_URL: "" },
    { MARS_PACKAGE_SUPABASE_URL: "https://example.org/?token=private" },
    { MARS_PACKAGE_SUPABASE_PUBLISHABLE_KEY: "" },
    { MARS_PACKAGE_SUPABASE_PUBLISHABLE_KEY: "sb_secret_fixture" },
    { MARS_PACKAGE_SUPABASE_PROVIDERS: "google,unsupported" },
  ])
    expect(() => packageCloudConfig({ ...fixture, ...override })).toThrow(
      /^(Desktop cloud packaging requires an HTTPS origin and a Supabase publishable key|Unsupported desktop cloud provider)\.$/,
    );
});

test("launch uses public defaults as a unit and never mixes projects", () => {
  const defaults = packageCloudConfig(fixture);
  expect(launchCloudConfig({}, defaults)).toEqual({
    origin: "https://desktop-fixture.invalid",
    publishableKey: fixture.MARS_PACKAGE_SUPABASE_PUBLISHABLE_KEY,
    providers: ["google", "github"],
  });
  expect(
    launchCloudConfig({ MARS_SUPABASE_PROVIDERS: "" }, defaults)?.providers,
  ).toEqual([]);
  const url = { MARS_SUPABASE_URL: "https://override.invalid" };
  const key = { MARS_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_override" };
  expect(launchCloudConfig(url, defaults)).toBeUndefined();
  expect(launchCloudConfig(key, defaults)).toBeUndefined();
  expect(launchCloudConfig({ ...url, ...key }, defaults)).toEqual({
    origin: url.MARS_SUPABASE_URL,
    publishableKey: key.MARS_SUPABASE_PUBLISHABLE_KEY,
    providers: [],
  });
});

test("only the desktop main bundle gets the public package settings", async () => {
  const output = await mkdtemp(join(tmpdir(), "mars-cloud-package-"));
  try {
    const config = packageCloudConfig({
      ...fixture,
      MARS_PACKAGE_SUPABASE_PROVIDERS: "github",
      UNRELATED: "never-bundle-this-fixture",
    });
    expect(config?.providers).toEqual(["github"]);
    await buildShell(output, config);
    for (const name of [
      "main.cjs",
      "managed.cjs",
      "preload.cjs",
      "renderer/renderer.js",
    ]) {
      const code = await readFile(join(output, name), "utf8");
      expect(code.includes(fixture.MARS_PACKAGE_SUPABASE_PUBLISHABLE_KEY)).toBe(
        name === "main.cjs",
      );
      expect(code).not.toContain("never-bundle-this-fixture");
    }
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
