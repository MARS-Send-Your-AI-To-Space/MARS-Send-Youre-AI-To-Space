import { expect, jest, test } from "bun:test";
import { KILL_GRACE_MS, killProcessGroup } from "./process-group";

const MISSING_PGID = 2 ** 30;

test("kill grace stays at 5000 ms", () => {
  expect(KILL_GRACE_MS).toBe(5000);
});

test("a missing process group without fallback is not escalated", () => {
  expect(killProcessGroup(MISSING_PGID)).toBeNull();
});

test("a missing process group falls back to SIGTERM then SIGKILL", () => {
  jest.useFakeTimers();
  try {
    const signals: string[] = [];
    const escalate = killProcessGroup(MISSING_PGID, {
      fallback: (signal) => signals.push(signal),
    });
    expect(escalate).not.toBeNull();
    jest.advanceTimersByTime(KILL_GRACE_MS - 1);
    expect(signals).toEqual(["SIGTERM"]);
    jest.advanceTimersByTime(1);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  } finally {
    jest.useRealTimers();
  }
});
