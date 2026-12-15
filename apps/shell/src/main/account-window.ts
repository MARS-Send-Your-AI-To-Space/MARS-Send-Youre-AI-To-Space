import { join } from "node:path";
import { app, BrowserWindow, ipcMain, type Session } from "electron";
import { SIGN_IN_CHANNEL } from "../shared/accounts";
import type { Account, openAccounts } from "./accounts";
import { SHELL_WEB_PREFERENCES } from "./security";

const page = "mars-shell://app/account.html";

export function promptAccount(
  accounts: Awaited<ReturnType<typeof openAccounts>>,
  session: Session,
  parent?: BrowserWindow,
) {
  const window = new BrowserWindow({
    title: "MARS · Local account",
    width: 470,
    height: 650,
    minWidth: 390,
    minHeight: 490,
    ...(parent ? { parent } : {}),
    modal: !!parent,
    autoHideMenuBar: true,
    backgroundColor: "#1b1c1f",
    webPreferences: {
      ...SHELL_WEB_PREFERENCES,
      session,
      preload: join(app.getAppPath(), "account.cjs"),
      additionalArguments: parent ? ["--mars-enroll"] : [],
    },
  });
  let pending = false;
  let selected: Account | undefined;
  return new Promise<Account | undefined>((resolve, reject) => {
    window.on("close", (event) => {
      if (pending) event.preventDefault();
    });
    window.once("closed", () => {
      ipcMain.removeHandler(SIGN_IN_CHANNEL);
      resolve(selected);
    });
    ipcMain.handle(SIGN_IN_CHANNEL, async (event, input) => {
      if (
        pending ||
        window.isDestroyed() ||
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame?.url !== page
      )
        return "Request refused.";
      pending = true;
      try {
        const result = await accounts.submit(input);
        if (typeof result === "string") return result;
        selected = result;
        window.destroy();
        return null;
      } catch {
        return "Could not save or open this account. Check your device storage.";
      } finally {
        pending = false;
      }
    });
    void window.loadURL(page).catch((error) => {
      reject(error);
      if (!window.isDestroyed()) window.destroy();
    });
  });
}
