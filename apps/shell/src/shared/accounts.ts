export const ACCOUNT_CHANNEL = "mars:account";
export const SIGN_IN_CHANNEL = "mars:sign-in";
export interface AccountApi {
  current(): Promise<string | null>;
  enroll(): Promise<string | null>;
  signOut(): Promise<void>;
}
