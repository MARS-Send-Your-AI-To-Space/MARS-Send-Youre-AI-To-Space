import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openAccounts } from "../src/main/accounts";

test("accounts preserve the first workspace, separate later users and verify credentials across restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-accounts-"));
  try {
    const store = await openAccounts(root);
    expect(store.enrolled).toBe(false);
    const first = {
      action: "create",
      name: "Ada",
      password: "an example passphrase",
    };
    for (const input of [
      null,
      { ...first, name: "../outside" },
      { ...first, password: "short" },
      { ...first, id: "custom" },
    ])
      expect(typeof (await store.submit(input))).toBe("string");
    expect(store.enrolled).toBe(false);
    const original = store.submit(first);
    expect(typeof (await store.submit(first))).toBe("string");
    expect(await original).toEqual({ name: "Ada", directory: root });
    expect(typeof (await store.submit({ ...first, name: "ada" }))).toBe(
      "string",
    );
    const second = await store.submit({ ...first, name: "Grace" });
    if (typeof second === "string") throw new Error(second);
    expect(dirname(second.directory)).toBe(join(root, "accounts"));
    const file = join(root, "desktop-accounts.json");
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain(first.password);
    const { users } = JSON.parse(raw);
    expect(users[0].hash).not.toBe(users[1].hash);
    if (process.platform !== "win32")
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    const reopened = await openAccounts(root);
    expect(reopened.enrolled).toBe(true);
    const login = { ...first, action: "login" };
    expect(await reopened.submit({ ...login, name: " GRACE " })).toEqual(
      second,
    );
    expect(await reopened.submit(login)).toEqual({
      name: "Ada",
      directory: root,
    });
    expect(
      await reopened.submit({ ...login, password: "incorrect password" }),
    ).toBe("Incorrect username or password.");
    await writeFile(file, '{"version":1,"users":[]}');
    await expect(openAccounts(root)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
