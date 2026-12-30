import type {
  AttributedProcess,
  MemorySample,
  MemorySnapshot,
  MemoryTotals,
  ProcessRecord,
} from "./types";

const UNIT = /^([\d,.]+)\s*([kmgt](?:i?b)?|b)?[+-]?$/iu;
const VALUE = /^([\d,.]+\s*(?:[kmgt](?:i?b)?|b)?[+-]?)(?=\s|$)/iu;

export function parseBytes(value: string): number | undefined {
  const match = value.trim().match(UNIT);
  if (!match?.[1]) return undefined;
  const amount = Number(match[1].replaceAll(",", ""));
  const prefix = match[2]?.[0]?.toLowerCase() ?? "b";
  const bytes = Math.round(amount * 1024 ** "bkmgt".indexOf(prefix));
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
}

function labeledFootprint(output: string, label: RegExp): number | undefined {
  for (const line of output.split("\n")) {
    const match = line.match(label);
    if (!match) continue;
    const token = line.slice(match[0].length).trimStart().match(VALUE)?.[1];
    if (token !== undefined) return parseBytes(token);
  }
  return undefined;
}

export function parseFootprint(output: string): number | undefined {
  return labeledFootprint(
    output,
    /^\s*(?:total\s+)?(?:physical footprint|phys_footprint)\s*:\s*/iu,
  );
}

export function parseVmmap(output: string): number | undefined {
  return labeledFootprint(output, /^\s*Physical footprint:\s*/iu);
}

export function parseTop(output: string): Map<number, number> {
  const samples = new Map<number, number>();
  let inTable = false;
  for (const line of output.split("\n")) {
    if (/^\s*PID\s+MEM\s*$/iu.test(line)) {
      samples.clear();
      inTable = true;
      continue;
    }
    if (!inTable) continue;
    const match = line.match(/^\s*(\d+)\s+(\S+)\s*$/u);
    if (!match?.[2]) continue;
    const bytes = parseBytes(match[2]);
    if (bytes !== undefined) samples.set(Number(match[1]), bytes);
  }
  return samples;
}

function procFields(output: string): Map<string, number> {
  const fields = new Map<string, number>();
  for (const [, label, value] of output.matchAll(
    /^(\w+):[ \t]+(\d+)[ \t]+kB[ \t]*$/gmu,
  )) {
    if (label && value) {
      const bytes = parseBytes(`${value} kB`);
      if (bytes !== undefined) fields.set(label, bytes);
    }
  }
  return fields;
}

export function parseSmapsRollup(output: string): MemorySample | undefined {
  const fields = procFields(output);
  const rssBytes = fields.get("Rss");
  const pssBytes = fields.get("Pss");
  const clean = fields.get("Private_Clean");
  const dirty = fields.get("Private_Dirty");
  if (
    rssBytes === undefined ||
    pssBytes === undefined ||
    clean === undefined ||
    dirty === undefined
  )
    return undefined;
  const privateBytes = clean + dirty;
  return {
    rssBytes,
    pssBytes,
    privateBytes,
    physicalBytes: privateBytes,
    source: "smaps_rollup",
  };
}

export function parseProcStatus(output: string): MemorySample | undefined {
  const fields = procFields(output);
  const rssBytes = fields.get("VmRSS");
  const privateBytes = fields.get("RssAnon");
  if (rssBytes === undefined || privateBytes === undefined) return undefined;
  return {
    rssBytes,
    privateBytes,
    physicalBytes: privateBytes,
    source: "proc_status",
  };
}

function completeTotals(
  totals: MemoryTotals,
  samples: readonly MemorySample[],
) {
  for (const key of ["pssBytes", "privateBytes"] as const) {
    if (samples.length && samples.every((sample) => sample[key] !== undefined))
      totals[key] = samples.reduce(
        (sum, sample) => sum + (sample[key] ?? 0),
        0,
      );
  }
}

export function aggregateMemory(
  included: AttributedProcess[],
  excluded: ProcessRecord[],
  footprints: ReadonlyMap<number, MemorySample>,
): MemorySnapshot {
  const result: MemorySnapshot = {
    physicalBytes: 0,
    rssBytes: 0,
    processes: [],
    excluded,
    categories: {
      main: { physicalBytes: 0, rssBytes: 0 },
      webkit: { physicalBytes: 0, rssBytes: 0 },
      workbench: { physicalBytes: 0, rssBytes: 0 },
      child: { physicalBytes: 0, rssBytes: 0 },
    },
  };
  for (const record of included) {
    const sample = footprints.get(record.pid);
    if (!sample)
      throw new Error(
        `No physical footprint for PID ${record.pid} (${record.command})`,
      );
    const rssBytes = sample.rssBytes ?? record.rssKiB * 1024;
    result.physicalBytes += sample.physicalBytes;
    result.rssBytes += rssBytes;
    result.categories[record.category].physicalBytes += sample.physicalBytes;
    result.categories[record.category].rssBytes += rssBytes;
    result.processes.push({ ...record, ...sample });
  }
  completeTotals(result, result.processes);
  for (const [category, totals] of Object.entries(result.categories))
    completeTotals(
      totals,
      result.processes.filter((record) => record.category === category),
    );
  return result;
}
