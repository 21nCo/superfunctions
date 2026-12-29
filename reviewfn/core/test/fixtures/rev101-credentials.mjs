const value = "test-credential-value";
const suffix = " failed to open fixture.txt";

function form(prefix, tail = suffix, secret = value) {
  const input = prefix + secret + tail;
  const argv = input.startsWith("Cookie:") ? ["Cookie:", secret] : input.split(" ");
  return { input, argv, expected: prefix + "[REDACTED]" + tail };
}

const names = ["secret-key", "private-key", "access-key", "passphrase", "passwd", "credentials", "client-secret",
  "auth-token", "db-password", "api-key", "access-token"];

export const namedCredential = "fixture-provider-value";
export const environmentCredential = "fixture-environment-value";

export const credentialForms = [
  form("password="),
  form("env DB_PASSWORD="),
  form("fixture-check -token "),
  form("fixture-check --client-secret "),
  form('fixture-check "--client-secret" '),
  form("fixture-check '--password' "),
  form("fixture-check --oidc.client-secret "),
  form("fixture-check --api-key="),
  { input: `fixture-check --password "${value}"${suffix}`, argv: ["fixture-check", "--password", value, suffix.trimStart()],
    expected: "fixture-check --password [REDACTED]", commandExpected: `fixture-check --password [REDACTED]${suffix}` },
  form("Bearer "),
  form("token "),
  form("key echo: ", suffix, ["sk", "test-example"].join("-")),
  { input: `HTTP_AUTHORIZATION: Basic ${value} parameter=extra`, expected: "HTTP_AUTHORIZATION: [REDACTED]" },
  { input: `proxyAuthorization: Basic ${value}`, expected: "proxyAuthorization: [REDACTED]" },
  form("Cookie: ", "", `theme=test-dark; session=${value}`),
  { input: `failed with {"dbPassword":"${value}","detail":"try again"}`, expected: 'failed with {"dbPassword":[REDACTED]' },
  { input: 'failed with {"credentials":{"login":"test-login","value":"test-private"},"exit":1}',
    expected: 'failed with {"credentials":[REDACTED]' },
  form("failed to connect to https://test-user:", "@example.test/path?a=one#detail"),
  form("endpoint:https://test-user:", "@example.test:443 next diagnostic", "test%2Fprivate:test-value"),
  ...names.flatMap(name => {
    const upper = name.toUpperCase().replaceAll("-", "_");
    const compactUpper = upper.replaceAll("_", "");
    const joined = name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    return [`--${name} `, `--${name}=`, `${name}=`, `--${upper} `, `${upper}=`, `APP_${upper}=`,
      `--${joined}=`, `${joined}=`, `APP_${compactUpper}=`].map(prefix => form("fixture-check " + prefix));
  }),
  form("starting AWS_SECRET_ACCESS_KEY="),
  form("starting DBPASSWORD="),
  form("provider output <%", "%> (retry)", namedCredential),
  form("cached output <%", "%> (retry)", environmentCredential),
];

export const plainDiagnostics = [
  "Missing password", "Please enter your password.", "Password expired yesterday", "No password configured",
  "The private key could not be loaded", "Unable to find the secret key", "Access keys are disabled",
  "Passphrase required", "passwd file missing", "No credentials were supplied", "Missing clientSecret",
  "Missing authToken", "dbPassword was empty", "Authorization check failed", "Cookie was rejected",
  "Invalid token:\r\n\"src/index.ts\" line 12", "Token expired", "Missing bearer", "The route uses authentication",
  "Use --no-cookie for this request", "Consider --skip-client-secret here", "Try --password", "DB_PASSWORD=\nRetrying",
  'config: {"detail":"missing password"}', "Visit https://example.test:443/help for details",
];
