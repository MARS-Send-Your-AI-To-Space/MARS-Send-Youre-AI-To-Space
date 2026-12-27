import { expect, test } from "bun:test";
import { renderChat } from "../src/webview/assistantView";
import { confirmDraftReplacement } from "../src/webview/dom";
import {
  modelNavigation,
  renderExtensions,
  renderSettings,
} from "../src/webview/workspaceViews";

class TestElement {
  dataset: Record<string, string> = {};
  disabled = false;
  textContent = "";
  children: TestElement[] = [];
  private onClick?: () => void;
  private onClose?: () => void;
  private parent?: TestElement;

  constructor(readonly tagName: string) {}

  setAttribute() {}

  append(...children: TestElement[]) {
    this.children.push(...children);
    for (const child of children) child.parent = this;
  }

  addEventListener(event: string, listener: () => void) {
    if (event === "click") this.onClick = listener;
    if (event === "close") this.onClose = listener;
  }

  click() {
    if (!this.disabled) this.onClick?.();
  }

  value = "";
  focus() {}
  dispatchEvent() {}
  replaceChildren(...children: TestElement[]) {
    this.children = children;
  }
  showModal() {}

  close() {
    this.onClose?.();
  }

  remove() {
    if (this.parent)
      this.parent.children = this.parent.children.filter(
        (child) => child !== this,
      );
  }

  descendants(): TestElement[] {
    return [this, ...this.children.flatMap((child) => child.descendants())];
  }
}

function withDocument(run: (body: TestElement) => void) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  const body = new TestElement("body");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      body,
      createElement: (tag: string) => new TestElement(tag),
      createTextNode: (text: string) =>
        Object.assign(new TestElement("#text"), { textContent: text }),
    },
  });
  try {
    run(body);
  } finally {
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  }
}

test("switching conversations requires confirmation before discarding a draft", () => {
  withDocument((body) => {
    let switches = 0;
    const switchChat = (draft: string) =>
      confirmDraftReplacement(draft, "", "Discard message?", "Discard", () => {
        switches++;
      });

    switchChat("");
    expect(switches).toBe(1);
    expect(body.children).toHaveLength(0);

    switchChat("unsent message");
    expect(switches).toBe(1);
    body
      .descendants()
      .find((node) => node.dataset.focusKey === "cancel-draft-replacement")
      ?.click();
    expect(switches).toBe(1);
    expect(body.children).toHaveLength(0);

    switchChat("unsent message");
    body
      .descendants()
      .find((node) => node.dataset.focusKey === "confirm-draft-replacement")
      ?.click();
    expect(switches).toBe(2);
    expect(body.children).toHaveLength(0);
  });
});

test("task handoff only prompts when replacing a different unsent request", () => {
  withDocument((body) => {
    const reply = "Add a regression test.";
    let draft = "";
    const handoff = () =>
      confirmDraftReplacement(
        draft,
        reply,
        "Replace request?",
        "Replace",
        () => {
          draft = reply;
        },
      );

    handoff();
    expect(draft).toBe(reply);
    handoff();
    expect(body.children).toHaveLength(0);

    draft = "An existing task request";
    handoff();
    expect(draft).toBe("An existing task request");
    body
      .descendants()
      .find((node) => node.dataset.focusKey === "cancel-draft-replacement")
      ?.click();
    expect(draft).toBe("An existing task request");

    handoff();
    body
      .descendants()
      .find((node) => node.dataset.focusKey === "confirm-draft-replacement")
      ?.click();
    expect(draft).toBe(reply);
  });
});

test("the model entry links to setup and reflects whether a key is saved", () => {
  withDocument(() => {
    let openCount = 0;
    const open = () => {
      openCount++;
    };
    const loading = modelNavigation(false, true, open);
    expect(loading.disabled).toBe(true);
    loading.click();
    const disconnected = modelNavigation(false, false, open);
    expect(disconnected.textContent).toBe("Connect model");
    disconnected.click();
    const connected = modelNavigation(true, false, open);
    expect(connected.textContent).toBe("Model connected");
    connected.click();
    expect(openCount).toBe(2);
  });
});

test("Settings leads with model setup and links to Project extensions", () => {
  withDocument(() => {
    let opened = false;
    const noop = () => {};
    const settings = renderSettings(false, false, undefined, {
      getKey: noop,
      setKey: noop,
      removeKey: noop,
      settings: noop,
      importConnection: noop,
      extensions: () => {
        opened = true;
      },
    });
    const elements = (settings as unknown as TestElement).descendants();
    expect(
      elements
        .filter((element) => element.tagName === "h2")
        .map((heading) => heading.children[0]?.textContent),
    ).toEqual([
      "Model connection",
      "Privacy",
      "Project extensions",
      "Task server",
    ]);
    elements
      .find((element) => element.dataset.focusKey === "settings-extensions")
      ?.click();
    expect(opened).toBe(true);
  });
});

test("the numbered Extensions guide retains its Skills dashboard link", () => {
  withDocument(() => {
    let opened = false;
    const extensions = renderExtensions(() => {
      opened = true;
    });
    const elements = (extensions as unknown as TestElement).descendants();
    expect(
      elements
        .filter((element) => element.tagName === "article")
        .map((article) => article.children[0]?.children[0]?.textContent),
    ).toEqual(["01", "02", "03"]);
    elements
      .find((element) => element.dataset.focusKey === "extensions-skills")
      ?.click();
    expect(opened).toBe(true);
  });
});

test("Make a task hands off an assistant reply without sending a chat", () => {
  withDocument(() => {
    const id = "6bd9a588-99e7-43ba-a674-840def2cb887";
    const reply = "Add a regression test.";
    const handoffs: string[] = [];
    let sends = 0;
    const noop = () => {};
    const chat = renderChat(
      {
        activeId: id,
        sessions: [
          {
            id,
            title: "Plan",
            messages: [
              { role: "user", content: "What should I do?" },
              { role: "assistant", content: reply },
            ],
          },
        ],
        draft: "",
        configured: true,
        consent: false,
        loading: false,
      },
      {
        draft: noop,
        consent: noop,
        send: () => sends++,
        settings: noop,
        task: (text) => handoffs.push(text),
      },
    );
    const elements = (chat as unknown as TestElement).descendants();
    expect(
      elements.find((node) => node.dataset.focusKey === "handoff-0"),
    ).toBeUndefined();
    elements.find((node) => node.dataset.focusKey === "handoff-1")?.click();
    expect(handoffs).toEqual([reply]);
    expect(sends).toBe(0);
  });
});

test("task handoff copies a request at the limit but explains why longer replies cannot be copied", () => {
  withDocument(() => {
    const id = "6bd9a588-99e7-43ba-a674-840def2cb887";
    const atLimit = "a".repeat(20_000);
    const tooLong = `${atLimit}b`;
    const handoffs: string[] = [];
    const noop = () => {};
    const chat = renderChat(
      {
        activeId: id,
        sessions: [
          {
            id,
            title: "Plan",
            messages: [
              { role: "assistant", content: atLimit },
              { role: "assistant", content: tooLong },
            ],
          },
        ],
        draft: "",
        configured: true,
        consent: false,
        loading: false,
      },
      {
        draft: noop,
        consent: noop,
        send: noop,
        settings: noop,
        task: (text) => handoffs.push(text),
      },
    );
    const elements = (chat as unknown as TestElement).descendants();
    elements.find((node) => node.dataset.focusKey === "handoff-0")?.click();
    expect(handoffs).toEqual([atLimit]);
    expect(
      elements.find((node) => node.dataset.focusKey === "handoff-1"),
    ).toBeUndefined();
    expect(elements.some((node) => node.textContent === tooLong)).toBe(true);
    expect(
      elements.some((node) => node.textContent.includes("20,000-character")),
    ).toBe(true);
  });
});

test("quick starts keep an unsent message until replacement is confirmed", () => {
  withDocument((body) => {
    const noop = () => {};
    const chat = renderChat(
      {
        activeId: "new",
        sessions: [],
        draft: "Keep this",
        configured: true,
        consent: false,
        loading: false,
      },
      { draft: noop, consent: noop, send: noop, settings: noop, task: noop },
    );
    body.append(chat as unknown as TestElement);
    const find = (key: string) =>
      body.descendants().find((node) => node.dataset.focusKey === key);
    find("suggestion-0")?.click();
    expect(find("cancel-draft-replacement")).toBeDefined();
    find("cancel-draft-replacement")?.click();
    expect(find("assistant-input")?.value).toBe("Keep this");
    find("suggestion-0")?.click();
    find("confirm-draft-replacement")?.click();
    expect(find("assistant-input")?.value).toContain("Help me think");
  });
});
