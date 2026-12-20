import { type CloudProvider, providers } from "../shared/cloud";

export type CloudConfig = {
  origin: string;
  publishableKey: string;
  providers: CloudProvider[];
};

export function cloudOrigin(value: string | undefined) {
  try {
    const url = new URL(value ?? "");
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.href === url.origin + "/"
    )
      return url.origin;
  } catch {}
  return undefined;
}

export function configuredProviders(value: string | undefined) {
  const enabled = value?.split(",").map((name) => name.trim());
  return providers.filter((provider) => enabled?.includes(provider));
}

export function packageCloudConfig(
  env: NodeJS.ProcessEnv,
): CloudConfig | undefined {
  const url = env.MARS_PACKAGE_SUPABASE_URL;
  const publishableKey = env.MARS_PACKAGE_SUPABASE_PUBLISHABLE_KEY;
  const names = env.MARS_PACKAGE_SUPABASE_PROVIDERS;
  if (!url && !publishableKey && !names) return undefined;

  const origin = cloudOrigin(url);
  if (
    !origin ||
    !publishableKey ||
    !/^sb_publishable_[A-Za-z0-9_-]+$/.test(publishableKey)
  )
    throw new Error(
      "Desktop cloud packaging requires an HTTPS origin and a Supabase publishable key.",
    );
  const requested = names || "google,github";
  const enabled = configuredProviders(requested);
  if (
    requested
      .split(",")
      .some((name) => !enabled.some((provider) => provider === name.trim()))
  )
    throw new Error("Unsupported desktop cloud provider.");
  return { origin, publishableKey, providers: enabled };
}

export function launchCloudConfig(
  env: NodeJS.ProcessEnv,
  bundled?: CloudConfig,
) {
  const url = env.MARS_SUPABASE_URL;
  const key = env.MARS_SUPABASE_PUBLISHABLE_KEY;
  const names = env.MARS_SUPABASE_PROVIDERS;
  // Never combine a runtime endpoint with a bundled project key (or vice versa).
  if (url !== undefined || key !== undefined) {
    const origin = cloudOrigin(url);
    if (!origin || !key?.startsWith("sb_publishable_")) return undefined;
    return {
      origin,
      publishableKey: key,
      providers: configuredProviders(names),
    };
  }
  if (!bundled || names === undefined) return bundled;
  return { ...bundled, providers: configuredProviders(names) };
}
