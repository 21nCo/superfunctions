import { RunFnError, validateWorkspacePath } from "@runfn/core";
import type { Api } from "./http.js";

export const WORKSPACE = "/data/home";
const MAX_REMOTE_PATH_BYTES = 4096;

export function workspacePath(api: Api, relativePath: string): string {
  const path = WORKSPACE + "/" + validateWorkspacePath(relativePath);
  if (Buffer.byteLength(path) > MAX_REMOTE_PATH_BYTES || api.containsKey(relativePath)) {
    throw new RunFnError("PATH_OUTSIDE");
  }
  return path;
}
