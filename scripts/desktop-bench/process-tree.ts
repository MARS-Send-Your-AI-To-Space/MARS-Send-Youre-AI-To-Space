import { basename } from "node:path";
import type {
  AppIdentity,
  AttributedProcess,
  Attribution,
  ProcessRecord,
} from "./types";

const MODEL_SERVERS = new Set([
  "llama-server",
  "llama-cli",
  "ollama",
  "ollama_runner",
  "mlx_lm.server",
  "vllm",
  "lmstudio",
  "lm studio",
  "koboldcpp",
]);

export function parseProcesses(
  output: string,
  argumentsOutput?: string,
): ProcessRecord[] {
  const argsByPid = new Map<number, string>();
  for (const line of argumentsOutput?.split("\n") ?? []) {
    const match = line.match(/^\s*(\d+)\s+(.+)$/u);
    if (match) argsByPid.set(Number(match[1]), match[2] ?? "");
  }
  return output.split("\n").flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/u);
    if (!match?.[4]) return [];
    const pid = Number(match[1]);
    const tail = match[4].trim();
    if (argumentsOutput !== undefined) {
      return [
        {
          pid,
          ppid: Number(match[2]),
          rssKiB: Number(match[3]),
          command: tail,
          args: argsByPid.get(pid) ?? "",
        },
      ];
    }
    const repeatedCommand = tail.match(/^(.+?)\s+\1(?:\s|$)/u);
    const [first = "", ...rest] = tail.split(/\s+/u);
    const command = repeatedCommand?.[1] ?? first;
    return [
      {
        pid,
        ppid: Number(match[2]),
        rssKiB: Number(match[3]),
        command,
        args: repeatedCommand
          ? tail.slice(command.length).trimStart()
          : rest.join(" "),
      },
    ];
  });
}

function executable(record: ProcessRecord): string {
  return basename(record.command)
    .toLowerCase()
    .replace(/\.exe$/u, "");
}

export function isWebKit(record: ProcessRecord): boolean {
  return /^(?:com\.apple\.webkit\.|webkit(?:web|network|gpu)process$)/iu.test(
    executable(record),
  );
}

function belongsToBundle(
  record: ProcessRecord,
  identity: AppIdentity,
): boolean {
  if (record.command.startsWith(`${identity.bundlePath}/`)) return true;
  if (
    record.args.includes(`${identity.bundlePath}/`) ||
    record.args.includes(`${identity.bundlePath}"`)
  )
    return true;
  return (
    identity.bundleId !== undefined &&
    record.args.split(/[\s="'(),]+/u).includes(identity.bundleId)
  );
}

function isModelServer(
  record: ProcessRecord,
  names: ReadonlySet<string>,
): boolean {
  if (names.has(executable(record))) return true;
  const tokens = record.args.split(/\s+/u);
  return tokens.some((argument, index) => {
    const token = argument.replace(/^["']|["']$/gu, "");
    return (
      (index === 0 && names.has(basename(token).toLowerCase())) ||
      ((tokens[index - 1] === "-m" || tokens[index - 1] === "-s") &&
        names.has(token.toLowerCase()))
    );
  });
}

export function attributeProcesses(
  processes: ProcessRecord[],
  roots: readonly number[],
  before: ReadonlySet<number>,
  identity: AppIdentity,
  extraExclusions: readonly string[] = [],
  {
    allowDelta = true,
    otherBundles = [],
  }: { allowDelta?: boolean; otherBundles?: readonly AppIdentity[] } = {},
): { included: AttributedProcess[]; excluded: ProcessRecord[] } {
  const rootSet = new Set(roots);
  const children = new Map<number, ProcessRecord[]>();
  for (const record of processes) {
    const siblings = children.get(record.ppid) ?? [];
    siblings.push(record);
    children.set(record.ppid, siblings);
  }
  const exclusions = new Set([
    ...MODEL_SERVERS,
    ...extraExclusions.map((name) => name.toLowerCase()),
  ]);
  const blocked = new Set<number>();
  function block(record: ProcessRecord) {
    if (blocked.has(record.pid)) return;
    blocked.add(record.pid);
    for (const child of children.get(record.pid) ?? []) block(child);
  }
  for (const record of processes) {
    if (!rootSet.has(record.pid) && isModelServer(record, exclusions))
      block(record);
  }

  const included: AttributedProcess[] = [];
  const seen = new Set<number>();
  function visit(record: ProcessRecord, attribution: Attribution) {
    if (seen.has(record.pid) || blocked.has(record.pid)) return;
    seen.add(record.pid);
    const category = rootSet.has(record.pid)
      ? "main"
      : isWebKit(record)
        ? "webkit"
        : /(?:^|[/\s-])workbench(?:[/.\s-]|$)/iu.test(
              `${record.command} ${record.args}`,
            )
          ? "workbench"
          : "child";
    included.push({ ...record, category, attribution });
    for (const child of children.get(record.pid) ?? [])
      visit(child, "descendant");
  }

  for (const record of processes)
    if (rootSet.has(record.pid)) visit(record, "root");
  for (const record of processes) {
    if (!isWebKit(record) || seen.has(record.pid)) continue;
    if (belongsToBundle(record, identity)) {
      visit(record, "bundle");
    } else if (
      allowDelta &&
      record.ppid === 1 &&
      !before.has(record.pid) &&
      !otherBundles.some((other) => belongsToBundle(record, other)) &&
      !/(?:^|[\s=])--?(?:client|application|bundle)[-\w]*identifier[\s=]+\S+/iu.test(
        record.args,
      )
    ) {
      visit(record, "launch-delta");
    }
  }
  return {
    included,
    excluded: processes.filter((record) => blocked.has(record.pid)),
  };
}
