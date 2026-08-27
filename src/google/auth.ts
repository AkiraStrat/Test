import { google } from "googleapis";
import { config, features } from "../config.js";

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar",
];

export function oauthClient() {
  return new google.auth.OAuth2(
    config.GOOGLE_CLIENT_ID,
    config.GOOGLE_CLIENT_SECRET,
    config.GOOGLE_REDIRECT_URI,
  );
}

/**
 * One long-lived refresh token, exchanged for access tokens by the library as
 * needed. Nothing here is per-request, so the assistant can run for weeks
 * without a human re-authenticating.
 */
function authorized() {
  if (!features.google) {
    throw new Error(
      "Google is not configured. Run `npm run auth:google` and set GOOGLE_REFRESH_TOKEN.",
    );
  }
  const client = oauthClient();
  client.setCredentials({ refresh_token: config.GOOGLE_REFRESH_TOKEN });
  return client;
}

export const gmail = () => google.gmail({ version: "v1", auth: authorized() });
export const calendar = () => google.calendar({ version: "v3", auth: authorized() });
