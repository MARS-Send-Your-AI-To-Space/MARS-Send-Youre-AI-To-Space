import { contextBridge, ipcRenderer } from "electron";
import { SIGN_IN_CHANNEL } from "../shared/accounts";

contextBridge.exposeInMainWorld(
  "marsLogin",
  Object.freeze({
    enrolling: process.argv.includes("--mars-enroll"),
    submit: (action: string, name: string, password: string) =>
      ipcRenderer.invoke(SIGN_IN_CHANNEL, { action, name, password }),
  }),
);
