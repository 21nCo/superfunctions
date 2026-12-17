import { createCliAuth } from "@clifn/core/auth";

const [command, homedir, issuer] = process.argv.slice(2);
const auth = createCliAuth({
  appName: "test-cli",
  paths: { homedir, env: {} },
  keychain: false,
  resolveAccount: async () => "test-account",
});

if (command === "login") {
  const result = await auth.login({
    issuer,
    clientId: "test-cli",
    resource: "https://api.example.test",
    scopes: ["memotron:read", "memotron:write"],
    flow: "device",
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else if (command === "refresh") {
  process.send?.("ready");
  const token = await auth.getAccessToken({ rejectedToken: "test-access-token-0" });
  // Ask the fixture API to verify the token without writing it to stdout.
  const response = await fetch(`${issuer}/api`, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) process.exitCode = 1;
}
