import { diffChars } from "diff/lib/diff/character.js";
import { describeAction } from "../gen-ui/useGenUIActions";
import type { AssistantSession } from "../shared/assistant";

type Message = AssistantSession["messages"][number];
type Interaction = NonNullable<Message["interaction"]>;
export function submittedFields({ action }: Interaction) {
  if (action.event !== "submit") return [];
  const { values } = action.payload;
  return Object.keys(values)
    .sort()
    .map((key) => `${key}: ${JSON.stringify(values[key])}`);
}

type Row = {
  left: Message | undefined;
  right: Message | undefined;
  same: boolean;
};

// Saved chats have at most 100 messages. Prefer matching prompts over
// repeated replies, and either same-role edit over a delete + insert (6).
export function compareMessages(left: Message[], right: Message[]): Row[] {
  const key = (message: Message) => {
    // Stored action text embeds a transcript-local messageIndex. Compare the
    // action here and check its target against the aligned rows below.
    if (!message.interaction)
      return JSON.stringify([message.role, message.content]);
    const { action } = message.interaction;
    const payload =
      action.event === "submit"
        ? submittedFields(message.interaction)
        : action.payload;
    return JSON.stringify([
      message.role,
      action.componentId,
      action.event,
      payload,
    ]);
  };
  const a = left.map(key);
  const b = right.map(key);
  const width = b.length + 1;
  const cost = new Uint16Array((a.length + 1) * width);
  const steps: ("both" | "left" | "right")[] = [];
  for (let i = a.length; i >= 0; i--) {
    for (let j = b.length; j >= 0; j--) {
      const index = i * width + j;
      if (i === a.length && j === b.length) continue;
      const remove = i < a.length ? 3 + (cost[index + width] ?? 0) : Infinity;
      const add = j < b.length ? 3 + (cost[index + 1] ?? 0) : Infinity;
      const edit = left[i]?.role === "user" ? 5 : 4;
      const pair =
        left[i]?.role === right[j]?.role
          ? (a[i] === b[j] ? 0 : edit) + (cost[index + width + 1] ?? 0)
          : Infinity;
      cost[index] = Math.min(remove, add, pair);
      steps[index] =
        pair === cost[index]
          ? "both"
          : remove === cost[index]
            ? "left"
            : "right";
    }
  }
  const rows: Row[] = [];
  const targets = new Map<number, number>();
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const step = steps[i * width + j];
    let same = step === "both" && a[i] === b[j];
    if (step === "both") {
      const from = left[i]?.interaction;
      const to = right[j]?.interaction;
      if (from && to)
        same &&= targets.get(from.messageIndex) === to.messageIndex;
      if (left[i]?.role === "assistant" && same) targets.set(i, j);
    }
    rows.push({
      same,
      left: step === "right" ? undefined : left[i++],
      right: step === "left" ? undefined : right[j++],
    });
  }
  return rows;
}

// Older histories don't record fork origins. Never infer them from titles.
export function initialPair(
  chats: (AssistantSession & { forkedFrom?: string })[],
  selected?: string,
) {
  const current = chats.findIndex((chat) => chat.id === selected);
  const indexes = new Map(chats.map((chat, i) => [chat.id, i]));
  for (const [copy, chat] of chats.entries()) {
    if (!chat.forkedFrom) continue;
    const original = indexes.get(chat.forkedFrom);
    if (original === undefined || original === copy) continue;
    if (current < 0 || current === copy || current === original)
      return [original, copy] as const;
  }
  return [Math.max(0, current), current > 0 ? 0 : 1] as const;
}

export function showChatComparison(
  doc: Document,
  chats: AssistantSession[],
  open: (id: string, dialog: HTMLDialogElement) => void,
  selected?: string,
) {
  const dialog = doc.createElement("dialog");
  dialog.className = "chat-comparison";
  dialog.setAttribute("aria-label", "Compare chats");
  dialog.setAttribute("closedby", "any");
  dialog.addEventListener(
    "close",
    () => {
      dialog.remove();
      // A workbench refresh can replace the opener while the dialog is up.
      if (doc.activeElement === doc.body) {
        const target =
          doc.querySelector<HTMLElement>(".comparison-search button:enabled") ??
          doc.querySelector<HTMLElement>(".page-search:enabled");
        target?.focus({ preventScroll: true });
      }
    },
    { once: true },
  );
  dialog.addEventListener("keydown", (event) => event.stopPropagation());
  function button(label: string, click: () => void) {
    const node = doc.createElement("button");
    node.className = "button";
    node.type = "button";
    node.textContent = label;
    node.addEventListener("click", click);
    return node;
  }
  const header = doc.createElement("header");
  const title = doc.createElement("h2");
  title.textContent = "Compare chats";
  header.append(
    title,
    button("Close", () => dialog.close()),
  );

  const controls = doc.createElement("div");
  controls.className = "comparison-pair";
  function picker(side: string, index: number) {
    const group = doc.createElement("div");
    const select = doc.createElement("select");
    select.setAttribute("aria-label", `${side} chat`);
    for (const chat of chats) {
      const option = doc.createElement("option");
      option.value = chat.id;
      option.textContent = `${chat.title} · ${chat.id.slice(0, 6)}`;
      select.append(option);
    }
    select.selectedIndex = index;
    select.addEventListener("change", update);
    const resume = button("Open", () => {
      if (!dialog.open || controls.inert) return;
      controls.inert = true;
      open(select.value, dialog);
    });
    resume.setAttribute("aria-label", `Open ${side} chat`);
    group.append(select, resume);
    controls.append(group);
    return select;
  }
  const [firstIndex, secondIndex] = initialPair(chats, selected);
  const left = picker("first", firstIndex);
  const right = picker("second", secondIndex);
  const toolbar = doc.createElement("div");
  toolbar.className = "comparison-nav";
  const status = doc.createElement("span");
  status.setAttribute("role", "status");
  const prev = button("Previous", () => jump(-1));
  const next = button("Next", () => jump(1));
  toolbar.append(status, prev, next);
  const transcript = doc.createElement("div");
  transcript.className = "comparison-transcript";
  transcript.tabIndex = 0;
  transcript.setAttribute("aria-label", "Chat messages");
  transcript.setAttribute("role", "region");
  let differences: HTMLElement[] = [];
  let current = 0;

  function jump(delta: number) {
    const count = differences.length;
    prev.disabled = next.disabled = count < 2;
    if (!count) {
      status.textContent = "Identical messages";
      return;
    }
    differences[current]?.classList.remove("current");
    current = (current + delta + count) % count;
    const row = differences[current];
    row?.classList.add("current");
    row?.scrollIntoView({ block: "start" });
    status.textContent = `Difference ${current + 1} of ${count}`;
  }

  function update() {
    for (const [select, other] of [
      [left, right],
      [right, left],
    ] as const)
      for (const option of Array.from(select.options))
        option.disabled = option.value === other.value;
    const a = chats[left.selectedIndex];
    const b = chats[right.selectedIndex];
    if (!a || !b) return;
    differences = [];
    current = 0;
    transcript.replaceChildren();
    transcript.scrollTop = 0;
    const deadline = performance.now() + 40;
    for (const { left: first, right: second, same } of compareMessages(
      a.messages,
      b.messages,
    )) {
      const row = doc.createElement("div");
      row.className = "comparison-pair";
      if (!same) {
        differences.push(row);
        row.classList.add("changed");
      }
      const changes =
        !same &&
        first &&
        second &&
        !first.interaction &&
        !second.interaction &&
        performance.now() < deadline
          ? diffChars(first.content, second.content, {
              maxEditLength: 128,
              timeout: 5,
            })
          : undefined;
      for (const [index, message] of [first, second].entries()) {
        const cell = doc.createElement("article");
        row.append(cell);
        if (!message) {
          cell.textContent = "No matching message";
          cell.className = "muted";
          continue;
        }
        const label = doc.createElement("strong");
        label.textContent = message.role === "user" ? "You" : "Assistant";
        cell.append(label);
        if (message.interaction) {
          cell.append(describeAction(message.interaction));
          const fields = submittedFields(message.interaction);
          if (fields.length) {
            const details = doc.createElement("details");
            const summary = doc.createElement("summary");
            summary.textContent = "Show submitted values";
            details.append(summary, fields.join("\n"));
            cell.append(details);
          }
          if (!same)
            cell.append(
              `\nCard: ${message.interaction.action.componentId} · Message ${message.interaction.messageIndex + 1}`,
            );
        } else if (changes) {
          for (const part of changes) {
            if (index === 0 ? part.added : part.removed) continue;
            if (part.added || part.removed) {
              const mark = doc.createElement("mark");
              mark.textContent = part.value;
              cell.append(mark);
            } else cell.append(part.value);
          }
        } else cell.append(message.content);
      }
      transcript.append(row);
    }
    jump(0);
  }
  dialog.append(header, controls, toolbar, transcript);
  doc.body.append(dialog);
  dialog.showModal();
  update();
}
