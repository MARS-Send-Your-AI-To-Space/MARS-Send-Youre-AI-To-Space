import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const username = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9_.-]{1,40}$/);
const password = z.string().min(12).max(256);
const entry = z
  .object({
    id: z.string().uuid(),
    name: username,
    salt: z.string().regex(/^[a-f0-9]{32}$/),
    hash: z.string().regex(/^[a-f0-9]{128}$/),
  })
  .strict();
const registry = z
  .object({ version: z.literal(1), users: z.array(entry).min(1) })
  .strict();
type User = z.infer<typeof entry>;
export type Account = { name: string; directory: string };

function derive(secret: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      secret,
      Buffer.from(salt, "hex"),
      64,
      { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

export async function openAccounts(root: string) {
  const path = join(root, "desktop-accounts.json");
  let users: User[] = [];
  try {
    users = registry.parse(JSON.parse(await readFile(path, "utf8"))).users;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // The first account owns the original desktop paths, including Chromium storage.
  function account(user: User): Account {
    return {
      name: user.name,
      directory: user === users[0] ? root : join(root, "accounts", user.id),
    };
  }
  let busy = false;
  return {
    get enrolled() {
      return users.length > 0;
    },
    async submit(input: unknown): Promise<Account | string> {
      if (busy) return "Please wait for the current request.";
      const result = z
        .object({
          action: z.enum(["create", "login"]),
          name: username,
          password,
        })
        .strict()
        .safeParse(input);
      if (!result.success)
        return "Use 1–40 letters, numbers, dots, underscores or hyphens and a 12–256 character password.";
      const { action, name, password: secret } = result.data;
      const user = users.find(
        (item) => item.name.toLowerCase() === name.toLowerCase(),
      );
      busy = true;
      try {
        if (action === "login") {
          const hash = await derive(
            secret,
            user?.salt ?? randomBytes(16).toString("hex"),
          );
          return user && timingSafeEqual(hash, Buffer.from(user.hash, "hex"))
            ? account(user)
            : "Incorrect username or password.";
        }
        if (user) return "That username is already taken.";
        const salt = randomBytes(16).toString("hex");
        const next = {
          id: randomUUID(),
          name,
          salt,
          hash: (await derive(secret, salt)).toString("hex"),
        };
        const temp = path + "." + randomUUID() + ".tmp";
        try {
          await writeFile(
            temp,
            JSON.stringify({ version: 1, users: [...users, next] }),
            { mode: 0o600, flag: "wx" },
          );
          await rename(temp, path);
        } finally {
          await rm(temp, { force: true }).catch(() => {});
        }
        users.push(next);
        return account(next);
      } finally {
        busy = false;
      }
    },
  };
}
