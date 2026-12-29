import type { BugReport } from "../../core/bug-report.js";
import { MAX_ISSUE_URL_LENGTH, type BotFnIssueRoute, type BugIssueLink } from "./types.js";

export const issueMarker = (id: string) => `<!-- watchfn-bug:${id} -->`;
export const MAX_GITHUB_BODY_LENGTH = 65_536;

/** A literal `@`, or an HTML reference that GitHub would decode to one. */
const MENTION = /@|&(?:#0*64(?!\d)|#x0*40(?![\da-f])|commat)/i;

/**
 * Puts the text in one code block. The fence is longer than any run of backticks
 * inside, so no report text can close it and nothing in it is read as Markdown,
 * HTML or a mention.
 */
function codeBlock(text: string): string {
  const longest = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2);
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

export function issueBody(target: BotFnIssueRoute["target"], { report }: BugReport, id: string): string {
  const clean = (value: string) => value.replace(/<!--\s*watchfn-bug:[\s\S]*?-->/g, "[reserved issue marker]");
  const text = [
    clean(report.description ?? ""),
    ...(report.steps?.length ? ["Steps:", ...report.steps.map((step, index) => `${index + 1}. ${clean(step)}`)] : []),
    `Severity: ${report.severity}`,
    ...(report.tags?.length ? [`Tags: ${report.tags.map(clean).join(", ")}`] : []),
  ].join("\n\n");
  // Whole text, not only the name: Markdown opened in one field could otherwise end the code in another.
  return `${target === "github" && MENTION.test(text) ? codeBlock(text) : text}\n\n${issueMarker(id)}`;
}

/** GitHub owner and repository names are case-insensitive; Linear team IDs are exact. */
export const sameProject = (target: BotFnIssueRoute["target"], a: string, b: string): boolean =>
  target === "github" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** The issues segment and number stay exact. */
export function githubIssuePathMatches(project: string, pathname: string, issueId: string): boolean {
  const expected = project.split("/");
  const actual = pathname.split("/");
  return (
    expected.length === 2 &&
    actual.length === 5 &&
    actual[0] === "" &&
    actual[3] === "issues" &&
    actual[4] === issueId &&
    sameProject("github", `${actual[1]}/${actual[2]}`, project)
  );
}

const githubPath = (route: BotFnIssueRoute) => `/repos/${route.project.split("/").map(encodeURIComponent).join("/")}/issues`;

/** Run the client's authentication flow without creating an issue. */
export async function checkGitHubIssueAccess(route: Extract<BotFnIssueRoute, { target: "github" }>, signal: AbortSignal): Promise<void> {
  await route.client.request(`${githubPath(route)}?per_page=1`, { method: "GET", signal, redirect: "error" });
}

/** Parses a provider's issue URL and refuses anything but a plain link on `origin`. */
function issueUrl(value: unknown, origin: string): URL {
  const url = new URL(String(value));
  if (url.origin !== origin || url.username || url.password || url.search || url.hash) throw new Error("Invalid issue URL");
  if (url.href.length > MAX_ISSUE_URL_LENGTH) throw new Error("Invalid issue URL");
  return url;
}

function githubLink(route: BotFnIssueRoute, value: any, id: string, expected?: string): BugIssueLink {
  if (
    !value ||
    !Number.isSafeInteger(value.number) ||
    value.number < 1 ||
    (expected && String(value.number) !== expected) ||
    value.pull_request ||
    typeof value.body !== "string" ||
    !value.body.includes(issueMarker(id))
  ) {
    throw new Error("Invalid issue receipt");
  }
  const url = issueUrl(value.html_url, "https://github.com");
  if (!githubIssuePathMatches(route.project, url.pathname, String(value.number))) throw new Error("Invalid issue URL");
  return { issueId: String(value.number), issueUrl: url.toString() };
}

function linearLink(route: BotFnIssueRoute, value: any, id: string, expected?: string): BugIssueLink {
  if (
    !value ||
    typeof value.id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(value.id) ||
    (expected && value.id !== expected) ||
    value.team?.id !== route.project ||
    typeof value.description !== "string" ||
    !value.description.includes(issueMarker(id)) ||
    typeof value.identifier !== "string" ||
    !/^[A-Za-z0-9]+-\d+$/.test(value.identifier)
  ) {
    throw new Error("Invalid issue receipt");
  }
  const url = issueUrl(value.url, "https://linear.app");
  const segments = url.pathname.split("/");
  if (segments.length < 4 || segments.length > 5 || !segments[1] || segments[2] !== "issue" || segments[3] !== value.identifier) throw new Error("Invalid issue URL");
  return { issueId: value.id, issueUrl: url.toString() };
}

/** No automatic create retries: a transport failure can follow a committed remote side effect. */
export async function createBotFnIssue(route: BotFnIssueRoute, event: BugReport, id: string, signal: AbortSignal): Promise<BugIssueLink> {
  const title = event.report.title;
  const body = issueBody(route.target, event, id);
  if (route.target === "github") {
    const issue = await route.client.request(githubPath(route), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, body }),
      signal,
      redirect: "error",
    });
    return githubLink(route, issue, id);
  }
  const result = await route.client.request<any>(
    `mutation WatchFnCreateIssue($teamId: String!, $title: String!, $description: String!) {
    issueCreate(input: {teamId: $teamId, title: $title, description: $description}) { success issue { id identifier url description team { id } } }
  }`,
    { teamId: route.project, title, description: body },
  );
  if (result?.issueCreate?.success !== true) throw new Error("Issue was not acknowledged");
  return linearLink(route, result.issueCreate.issue, id);
}

/** Verify an operator-selected issue against the trusted destination and the stable report marker. */
export async function verifyBotFnIssue(route: BotFnIssueRoute, issueId: string, id: string, signal: AbortSignal): Promise<BugIssueLink> {
  if (route.target === "github") {
    if (!/^[1-9]\d{0,14}$/.test(issueId)) throw new Error("Invalid issue ID");
    return githubLink(route, await route.client.request(`${githubPath(route)}/${issueId}`, { signal, redirect: "error" }), id, issueId);
  }
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(issueId)) throw new Error("Invalid issue ID");
  const result = await route.client.request<any>(
    `query WatchFnVerifyIssue($id: String!) { issue(id: $id) { id identifier url description team { id } } }`,
    { id: issueId },
  );
  return linearLink(route, result?.issue, id, issueId);
}
