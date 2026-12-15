const assert = require("node:assert/strict");
const { app, dialog } = require("electron");
const { once } = require("node:events");
const step = process.env.ACCOUNT_STEP;
Object.defineProperty(app, "isPackaged", { value: true });
dialog.showErrorBox = (_, message) => {
  throw new Error(message);
};
const timeout = setTimeout(() => app.exit(2), 15000);
let prompted = false;
async function verify(window) {
  const contents = window.webContents;
  const run = (code) => contents.executeJavaScript(code);
  await once(contents, "did-finish-load");
  if (contents.getURL() === "mars-shell://app/account.html") {
    prompted = true;
    assert.equal(await run("typeof marsAccount"), "undefined");
    assert.equal(await run("localStorage.getItem('legacy')"), null);
    if (step === "second")
      await run("document.querySelector('#switch').click()");
    await run(`document.querySelector('#username').value='${step === "second" ? "Grace" : "Ada"}';
      document.querySelector('#password').value=document.querySelector('#confirm').value='fixture passphrase';
      document.querySelector('form').requestSubmit()`);
    return;
  }
  assert.equal(contents.getURL(), "mars-shell://app/index.html");
  if (step === "enroll") {
    assert.equal(await run("marsAccount.current()"), null);
    await run("localStorage.setItem('legacy','draft')");
    assert.equal(await run("marsAccount.enroll()"), "Ada");
  } else {
    assert.equal(
      await run("marsAccount.current()"),
      step === "second" ? "Grace" : "Ada",
    );
    assert.equal(
      await run("localStorage.getItem('legacy')"),
      step === "second" ? null : "draft",
    );
  }
  assert.equal(prompted, true);
  contents.session.flushStorageData();
  clearTimeout(timeout);
  if (step === "enroll") {
    app.relaunch = () => console.log("ACCOUNT_OK");
    await run("void marsAccount.signOut()");
  } else {
    console.log("ACCOUNT_OK");
    app.quit();
  }
}
app.on("browser-window-created", (_, window) => {
  verify(window).catch((error) => {
    console.error(error);
    app.exit(1);
  });
});
require("./main.cjs");
