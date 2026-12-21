import { expect, test } from "bun:test";
import { renderChat } from "../src/webview/assistantView";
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

  constructor(readonly tagName: string) {}

  setAttribute() {}

  append(child: TestElement) {
    this.children.push(child);
  }

  addEventListener(event: string, listener: () => void) {
    if (event === "click") this.onClick = listener;
  }

  click() {
    if (!this.disabled) this.onClick?.();
  }

  descendants(): TestElement[] {
    return [this, ...this.children.flatMap((child) => child.descendants())];
  }
}

function withDocument(run: () => void) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement: (tag: string) => new TestElement(tag),
      createTextNode: (text: string) =>
        Object.assign(new TestElement("#text"), { textContent: text }),
    },
  });
  try {
    run();
  } finally {
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  }
}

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
