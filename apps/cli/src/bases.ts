import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type BasePolicy,
  createStdinPrompter,
  DEFAULT_HOST_PORT,
  DEFAULT_RELAY_PORT,
  HostBaseService,
  type HostServiceEvent,
  RelayServer,
} from "@mars/workbench";
import { parseArgs } from "./cli-args";
import { CliUsageError, unknownCommand } from "./cli-errors";
import { BASES_USAGE } from "./usage";

function parsePort(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) > 65535) {
    throw new CliUsageError("--port must be an integer between 0 and 65535.");
  }
  return Number(value);
}

function parsePolicy(value: string | undefined): BasePolicy {
  if (value === undefined) return "read_write";
  if (value !== "read_only" && value !== "read_write" && value !== "full") {
    throw new CliUsageError("--policy must be read_only, read_write or full.");
  }
  return value;
}

function untilStopped(
  stopped: Promise<unknown>,
  stop: () => unknown,
): Promise<unknown> {
  const interrupt = () => {
    void stop();
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  return stopped.finally(() => {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  });
}

async function runHost(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      host: { type: "string" },
      port: { type: "string" },
      state: { type: "string" },
      policy: { type: "string" },
      advertise: { type: "string" },
    },
  });
  const bindHost = values.host ?? "127.0.0.1";
  const port = parsePort(values.port, DEFAULT_HOST_PORT);
  const policy = parsePolicy(values.policy);
  const stateDir = resolve(values.state ?? join(homedir(), ".mars", "host"));
  const prompter = createStdinPrompter();
  const printEvent = (event: HostServiceEvent): void => {
    switch (event.type) {
      case "paired":
        console.log(
          `Paired Base: ${event.name} (${event.baseId}), policy ${event.policy}.`,
        );
        break;
      case "pairing_denied":
        console.log(`Pairing refused: ${event.message}`);
        break;
      case "base":
        console.log(
          event.online
            ? `Base online: ${event.name} (${event.baseId}), session ${event.sessionId ?? ""}.`
            : `Base offline: ${event.name} (${event.baseId}).`,
        );
        break;
      case "revoked":
        console.log(`Base revoked: ${event.name} (${event.baseId}).`);
        break;
      case "stopped":
        console.log(`Stopped everything on ${event.baseId}.`);
        break;
      case "safety_phrase":
      case "audit":
        break;
    }
  };
  const service = new HostBaseService({
    stateDir,
    host: bindHost,
    port,
    defaultPolicy: policy,
    ...(values.advertise !== undefined
      ? { advertiseHost: values.advertise }
      : {}),
    confirmSafetyPhrase: async (phrase, baseName) => {
      console.log(`Safety phrase for ${baseName}: ${phrase}`);
      const answer = await prompter.ask(
        "Does the Base show this same phrase? Type y to confirm: ",
      );
      return answer !== null && /^(y|yes)$/i.test(answer.trim());
    },
    onEvent: printEvent,
  });
  await service.start();
  const joinInfo = service.issueJoin();
  const seconds = Math.max(
    0,
    Math.round((joinInfo.expires_at - Date.now()) / 1000),
  );
  const minutes = Math.floor(seconds / 60);
  const restSeconds = seconds % 60;
  console.log(`Host pin: ${joinInfo.pin}`);
  console.log(
    `Join line (one-time, expires at ${new Date(joinInfo.expires_at).toISOString()}, in ${minutes}:${String(restSeconds).padStart(2, "0")}):`,
  );
  console.log(joinInfo.joinLine);
  console.log(
    "Waiting for a Base. The join key is shown once and burns on use.",
  );
  console.log("Commands run with no OS isolation on the Base you approve.");
  for (const existing of service.listBases()) {
    console.log(
      `Paired Base: ${existing.name} (${existing.base_id}), policy ${existing.policy}.`,
    );
  }
  const stopped = Promise.withResolvers<void>();
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void service.stop().finally(() => stopped.resolve());
  };
  const interrupt = () => stop();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    await untilStopped(stopped.promise, stop).catch(() => undefined);
    // Keep the host alive until a signal stops it.
    await new Promise<void>((resolvePromise) => {
      const keepAlive = setInterval(() => {
        if (stopping) {
          clearInterval(keepAlive);
          resolvePromise();
        }
      }, 50);
      keepAlive.unref?.();
    });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    prompter.close?.();
    await service.stop();
  }
}

async function runRelay(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      host: { type: "string" },
      port: { type: "string" },
      state: { type: "string" },
      "host-key": { type: "string", multiple: true },
    },
  });
  const bindHost = values.host ?? "127.0.0.1";
  const port = parsePort(values.port, DEFAULT_RELAY_PORT);
  const stateDir = resolve(values.state ?? join(homedir(), ".mars", "relay"));
  const allowedHostPublicKeys = (values["host-key"] ?? [])
    .map((value) => value.trim())
    .filter(Boolean);
  if (allowedHostPublicKeys.length === 0) {
    throw new CliUsageError(
      "Give at least one --host-key <host public key> that this relay accepts.",
    );
  }
  const relay = await RelayServer.start({
    host: bindHost,
    port,
    stateDir,
    allowedHostPublicKeys,
    onLog: (entry) => {
      console.log(JSON.stringify(entry));
    },
  });
  console.log(`Relay listening at ${relay.host}:${relay.port}`);
  console.log(`Relay certificate pin: ${relay.pin}`);
  console.log(
    "The relay forwards ciphertext only and logs routing metadata buckets.",
  );
  const stopped = Promise.withResolvers<void>();
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void relay.stop().finally(() => stopped.resolve());
  };
  const interrupt = () => stop();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    await stopped.promise;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await relay.stop();
  }
}

export async function runBases(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (action === "host") {
    await runHost(rest);
    return;
  }
  if (action === "relay") {
    await runRelay(rest);
    return;
  }
  throw new CliUsageError(
    action ? unknownCommand(action, "bases") : BASES_USAGE,
  );
}
