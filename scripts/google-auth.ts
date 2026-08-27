/**
 * One-time helper: opens the Google consent screen, catches the redirect on
 * localhost, and prints the refresh token to paste into .env.
 *
 *   npm run auth:google
 *
 * Run it on your laptop (not the EC2 box) so the browser redirect works, then
 * copy GOOGLE_REFRESH_TOKEN into the server's .env.
 */
import http from "node:http";
import { URL } from "node:url";
import { config } from "../src/config.js";
import { GOOGLE_SCOPES, oauthClient } from "../src/google/auth.js";

if (!config.GOOGLE_CLIENT_ID || !config.GOOGLE_CLIENT_SECRET) {
  console.error("Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env first.");
  process.exit(1);
}

const redirect = new URL(config.GOOGLE_REDIRECT_URI);
const client = oauthClient();

const url = client.generateAuthUrl({
  access_type: "offline",
  prompt: "consent", // forces a refresh token even on re-authorisation
  scope: GOOGLE_SCOPES,
});

const server = http.createServer(async (req, res) => {
  if (!req.url?.startsWith(redirect.pathname)) {
    res.writeHead(404).end();
    return;
  }
  const code = new URL(req.url, `http://${redirect.host}`).searchParams.get("code");
  if (!code) {
    res.writeHead(400).end("Missing ?code");
    return;
  }
  try {
    const { tokens } = await client.getToken(code);
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("Authorised. You can close this tab and return to the terminal.");
    console.log("\nAdd this to your .env:\n");
    console.log(`GOOGLE_REFRESH_TOKEN=${tokens.refresh_token}`);
    if (!tokens.refresh_token) {
      console.log(
        "\n(No refresh token returned — revoke the app at " +
          "https://myaccount.google.com/permissions and run this again.)",
      );
    }
  } catch (err) {
    res.writeHead(500).end("Token exchange failed — see terminal.");
    console.error(err);
  } finally {
    server.close();
  }
});

server.listen(Number(redirect.port || 80), () => {
  console.log("Open this URL in your browser:\n");
  console.log(url);
  console.log(`\nWaiting for the redirect on ${config.GOOGLE_REDIRECT_URI} ...`);
});
