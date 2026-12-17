import { isPortableOutputName } from "../paths.js";

const extensions = { svg: "svg", react: "tsx", svelte: "svelte" } as const;

export function componentFile(framework: keyof typeof extensions, name: string): string {
  if (framework === "react" && /^(?:index|types)$/i.test(name)) {
    throw new Error(`React target reserves the component name "${name}". Use a different name in the config.`);
  }
  const path = `${name}.${extensions[framework]}`;
  if (!isPortableOutputName(path)) {
    throw new Error(`Generated filename ${path} is not portable across filesystems`);
  }
  return path;
}
