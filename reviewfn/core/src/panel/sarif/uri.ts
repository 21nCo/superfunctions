/** Longest URI that is read. A path at the usual 4,096-byte limit with every byte percent-encoded still fits. */
export const SARIF_URI_CHARACTERS = 16 * 1024;

export type SarifUriRejection =
  | "over-budget"
  /** Not a URI: a character it cannot hold, a broken percent escape or a broken authority. */
  | "malformed-uri"
  /** A path segment that is not UTF-8 or hides a control character or, in a file path, is empty or hides a separator. */
  | "unreadable-path"
  /** A local path that is not in the committed workspace. */
  | "outside-repository";

/** Only `repository` carries a path, so no other outcome can become an anchor. None repeats text from the log. */
export type SarifUriPlacement =
  | { readonly status: "repository"; readonly path: string }
  | { readonly status: "external"; readonly scheme: "file" | "https" }
  /** A readable reference that names no single file here: another scheme, a query or fragment, or a directory. */
  | { readonly status: "unplaced"; readonly reason: "unsupported-form" | "directory" }
  | { readonly status: "rejected"; readonly reason: SarifUriRejection };

// `URL` drops or rewrites these instead of refusing them, so they are refused before it sees the text.
const forbiddenPattern = /[\s"<>\\`{}\p{Cc}\p{Cs}]/u;
const brokenEscapePattern = /%(?![0-9a-f]{2})/i;
const controlPattern = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const separatorPattern = /[/\\]/;

function rejected(reason: SarifUriRejection): SarifUriPlacement {
  return { status: "rejected", reason };
}

/** The host of an absolute URI by the standard parser, which is empty for a local file, or undefined when it does not parse. */
function hostOf(uri: string): string | undefined {
  try { return new URL(uri).hostname; }
  catch { return undefined; }
}

/** Decode each segment on its own, so an escaped separator cannot change where the segments split. */
function decodeSegments(path: string): string[] | undefined {
  try {
    const segments = path.split("/").map(decodeURIComponent);
    return segments.some(segment => controlPattern.test(segment)) ? undefined : segments;
  } catch { return undefined; }
}

/** The segments of a file path, without the slash that starts an absolute one. */
function decodeFilePath(path: string): string[] | undefined {
  const segments = decodeSegments(path.replace(/^\//, ""));
  // Only the last segment may be empty, where it marks a directory.
  return segments?.some((segment, index) => separatorPattern.test(segment) || (!segment && index < segments.length - 1)) ? undefined : segments;
}

/** Resolve dot segments, or return undefined when they climb above the filesystem root or out of `workspace`. */
function resolveDots(segments: readonly string[], workspace: readonly string[]): string[] | undefined {
  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment === "..") {
      const atWorkspace = resolved.length === workspace.length && workspace.every((name, index) => resolved[index] === name);
      if (atWorkspace || resolved.pop() === undefined) return undefined;
    } else if (segment && segment !== ".") resolved.push(segment);
  }
  return resolved;
}

function rootSegments(root: string): readonly string[] {
  const segments = root.replace(/\/$/, "").split("/").slice(1);
  if (!root.startsWith("/") || segments.some(segment => !segment || segment === "." || segment === "..")) throw new TypeError("The workspace root must be a normalized absolute POSIX path.");
  return segments;
}

/** Place a local path. An absolute path is one on the machine that ran the tool, where the workspace was at `root`. */
function placeLocal(segments: readonly string[], absolute: boolean, root: readonly string[]): SarifUriPlacement {
  const start = absolute ? root : [];
  const resolved = resolveDots(segments, start);
  if (!resolved || start.some((segment, index) => resolved[index] !== segment)) return rejected("outside-repository");
  const relative = resolved.slice(start.length);
  // Git never commits an entry with this name, in any case.
  if (relative.some(segment => segment.toLowerCase() === ".git")) return rejected("outside-repository");
  if (!relative.length || ["", ".", ".."].includes(segments[segments.length - 1])) return { status: "unplaced", reason: "directory" };
  return { status: "repository", path: relative.join("/") };
}

/**
 * Classify the `uri` of a SARIF artifact location that stands on its own. A relative reference is taken from the
 * workspace root, so a caller must first apply a `uriBaseId`. `root` is where the tool saw the workspace. The URI is
 * untrusted and only its text is read: that the commit has a file at the path is for anchor verification to check.
 */
export function classifySarifUri(uri: string, root: string): SarifUriPlacement {
  const workspace = rootSegments(root);
  if (uri.length > SARIF_URI_CHARACTERS) return rejected("over-budget");
  if (forbiddenPattern.test(uri) || brokenEscapePattern.test(uri)) return rejected("malformed-uri");

  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(uri)?.[1].toLowerCase();
  // A colon in the first segment ends a scheme, so without a valid one it has to be escaped or follow "./".
  if (scheme === undefined && /^[^/?#]*:/.test(uri)) return rejected("malformed-uri");
  if (scheme === "https") {
    // `URL` would also find a host in "https:host" and "https:///host".
    const remotePath = /^https:\/\/[^/?#]+([^?#]*)/i.exec(uri)?.[1];
    if (remotePath === undefined || !hostOf(uri)) return rejected("malformed-uri");
    // A server may give an empty segment or an escaped separator a meaning, so only the text has to be readable.
    return decodeSegments(remotePath) ? { status: "external", scheme } : rejected("unreadable-path");
  }
  if (scheme !== undefined && scheme !== "file") {
    const brokenAuthority = uri.startsWith("//", scheme.length + 1) && hostOf(uri) === undefined;
    return brokenAuthority ? rejected("malformed-uri") : { status: "unplaced", reason: "unsupported-form" };
  }

  // A reference without a scheme has the workspace's own, so "//host/path" names a file on another host too.
  const rest = scheme === undefined ? uri : uri.slice("file:".length);
  const authority = /^\/\/([^/?#]*)/.exec(rest)?.[1];
  // The parser reads every spelling of localhost as no host. It also reads a drive letter here as a local path.
  const host = authority ? hostOf(`file:${rest}`) : "";
  if (host === undefined || /^[a-z][:|]$/i.test(authority ?? "")) return rejected("malformed-uri");
  const path = authority === undefined ? rest : rest.slice(2 + authority.length) || "/";
  const segments = decodeFilePath(path.replace(/[?#].*$/, ""));
  if (!segments) return rejected("unreadable-path");
  if (host) return { status: "external", scheme: "file" };

  const placed = placeLocal(segments, path.startsWith("/"), workspace);
  // A file has no query or fragment. An unescaped "?" or "#" in a file name looks the same, so neither is guessed.
  const unsupported = /[?#]/.test(path) || (scheme === "file" && !path.startsWith("/"));
  // An escaping path is refused in every form.
  return unsupported && placed.status !== "rejected" ? { status: "unplaced", reason: "unsupported-form" } : placed;
}
