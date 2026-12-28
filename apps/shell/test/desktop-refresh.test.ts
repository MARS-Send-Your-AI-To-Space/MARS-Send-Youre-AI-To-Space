import { expect, test } from "bun:test";
import {
  desktopPolling,
  POLL_MS,
  sameData,
} from "../src/renderer/desktop-refresh";

function harness() {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  let resumes = 0;
  const poll = desktopPolling(doc as unknown as Document, () => resumes++);
  return { doc, poll, resumes: () => resumes };
}

test("idle polling slows after an unchanged refresh; active work keeps the five-second cadence", () => {
  const { poll } = harness();
  const minute = (stayActive: boolean, urgent: boolean) => {
    poll.finished(stayActive);
    let reads = 0;
    for (let ms = POLL_MS; ms <= 60_000; ms += POLL_MS) {
      if (!poll.tick(urgent)) continue;
      reads++;
      poll.finished(stayActive);
    }
    return reads;
  };
  expect(minute(false, false)).toBe(2);
  expect(minute(true, false)).toBe(12);
  expect(minute(false, true)).toBe(12);
  poll.dispose();
});

test("hidden windows skip polling and resume immediately; input wakes idle polling", () => {
  const { doc, poll, resumes } = harness();
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(poll.tick(true)).toBe(false);
  expect(resumes()).toBe(0);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(resumes()).toBe(1);
  for (const type of ["click", "keydown"]) {
    poll.finished(false);
    expect(poll.tick(false)).toBe(false);
    doc.dispatchEvent(new Event(type));
    expect(poll.tick(false)).toBe(true);
  }
  poll.dispose();
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(resumes()).toBe(1);
});

test("bridge comparison catches same-ID, same-length edits and optional fields", () => {
  const chat = { id: "1", messages: [{ content: "before" }] };
  const copy = structuredClone(chat);
  expect(sameData([chat], [copy])).toBe(true);
  copy.messages[0] = { content: "edited" };
  expect(sameData([chat], [copy])).toBe(false);
  expect(sameData(chat, { ...chat, forkedFrom: "2" })).toBe(false);
  expect(sameData({ ...chat, forkedFrom: "2" }, chat)).toBe(false);
  expect(sameData([{ revision: 1 }], [{ revision: 2 }])).toBe(false);
  expect(sameData([], {})).toBe(false);
  expect(sameData([null], [])).toBe(false);
});
