export interface WindowsFile {
  readonly identity: string;
  isCurrent(): boolean;
  read(): Buffer;
  write(bytes: Buffer): void;
  truncate(): void;
  close(): void;
  rollback(): void;
}

export function openWindowsFile(path: string, mode: "identify" | "read" | "replace" | "create" | "append"): WindowsFile;
