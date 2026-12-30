import type { DesktopHostLoginApi } from "../shared/desktop-host";
import { loginReply } from "../shared/tauri-replies";

window.__MARS_BIND__?.(loginReply);

declare global {
  interface Window {
    readonly marsLogin: DesktopHostLoginApi;
  }
}
const login = window.marsLogin;
function required<T extends HTMLElement = HTMLElement>(selector: string) {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error("Missing account field: " + selector);
  return element;
}
const form = required<HTMLFormElement>("form");
const username = required<HTMLInputElement>("#username");
const password = required<HTMLInputElement>("#password");
const confirm = required<HTMLInputElement>("#confirm");
const submit = required<HTMLButtonElement>("#submit");
const toggle = required<HTMLButtonElement>("#switch");
const error = required("#error");
let creating = login.enrolling;

function update() {
  const title = creating ? "Create account" : "Sign in";
  required("#heading").textContent = title;
  required("#description").textContent = creating
    ? (login.enrolling
        ? "Keep your current workspace. "
        : "Start with a separate workspace. ") +
      "Choose a password with at least 12 characters."
    : "Open your workspace on this device.";
  submit.textContent = title;
  toggle.hidden = login.enrolling || login.singleAccount === true;
  toggle.textContent = creating ? "Back to sign in" : "Create another account";
  password.autocomplete = creating ? "new-password" : "current-password";
  password.minLength = creating ? 12 : 1;
  confirm.required = creating;
  const label = required<HTMLElement>("#confirmation");
  label.hidden = !creating;
  label.className = creating ? "field" : "";
  password.value = confirm.value = "";
  error.textContent = "";
  username.focus();
}
toggle.addEventListener("click", () => {
  creating = !creating;
  update();
});
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  if (creating && password.value !== confirm.value) {
    error.textContent = "Passwords do not match.";
    confirm.focus();
    return;
  }
  submit.disabled = toggle.disabled = true;
  error.textContent = "";
  try {
    error.textContent = await login.submit(
      creating ? "create" : "login",
      username.value,
      password.value,
    );
  } catch {
    error.textContent = "Could not open this account. Try again.";
  } finally {
    password.value = confirm.value = "";
    submit.disabled = toggle.disabled = false;
    password.focus();
  }
});
update();
