import type { ExecCommand, ExecOptions, ExecResult } from "./execution.js";
import type { WorkspaceApplyOptions, WorkspaceStatus } from "./files.js";
import type { CopyInOptions, CopyOptions } from "./archive.js";

export type MachineMetadata = Readonly<Record<string, string>>;

export interface MachineRef {
  readonly provider: string;
  readonly id: string;
}

export type MachineState = "running" | "paused";

export interface AdapterMachine {
  readonly id: string;
  readonly state?: MachineState;
  readonly metadata?: MachineMetadata;
  readonly expiresAt: number;
  /** Set to true for allocations that may extend their hard deadline. Omission means a fixed end on attach. */
  readonly persistent?: boolean;
  readonly leaseExpiresAt?: number;
  readonly leaseMs?: number;
}

export interface MachineInfo extends MachineRef, AdapterMachine {}

export interface Machine extends MachineInfo {
  stop(): Promise<void>;
  exec(command: ExecCommand, options: ExecOptions): Promise<ExecResult>;
  readonly files: MachineFiles;
  readonly workspace?: MachineWorkspace;
  readonly service?: MachineService;
  readonly ports: {
    forward(options: PortForwardOptions): Promise<PortForward>;
    url(port: number, options?: PortUrlOptions): Promise<MachinePortUrl>;
  };
  readonly snapshots: { create(options: SnapshotCreateOptions): Promise<SnapshotInfo> };
  pause(): Promise<void>;
  resume(): Promise<void>;
  /** Confirms the current hard deadline and can only move it later. */
  extend?(options: ExtendMachineOptions): Promise<number>;
}

export interface CreateMachineOptions {
  readonly provider: string;
  readonly template?: string;
  readonly snapshot?: SnapshotRef;
  readonly metadata?: MachineMetadata;
  readonly maxLifeMs: number;
  readonly leaseMs?: number;
  readonly lifetime?: "lease" | "persistent";
  readonly operationId?: string;
  readonly signal?: AbortSignal;
}

export interface ListMachinesOptions {
  readonly provider?: string;
  readonly metadata?: MachineMetadata;
}

export interface AdapterCreateOptions extends Omit<CreateMachineOptions, "provider" | "signal" | "operationId" | "snapshot"> {
  readonly snapshot?: string;
  /** The adapter must resolve replays to the same creation, even if the first response was lost. */
  readonly idempotencyKey: string;
}

export interface AdapterExecOptions {
  readonly command: string | readonly string[];
  /** Relative to the workspace. "." or omission means the workspace root. */
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly onStart?: () => void;
  readonly onStdout?: (chunk: Uint8Array) => void;
  readonly onStderr?: (chunk: Uint8Array) => void;
}

export interface AdapterCapabilities {
  readonly deadline?: boolean;
  readonly renew?: boolean;
  readonly exec?: boolean;
  readonly upload?: boolean;
  readonly download?: boolean;
  readonly archiveUpload?: boolean;
  readonly archiveDownload?: boolean;
  readonly persistent?: boolean;
  readonly privateForward?: boolean;
  readonly portUrl?: boolean;
  readonly pause?: boolean;
  readonly snapshots?: boolean;
  readonly snapshotContents?: SnapshotContents;
  readonly supervisedService?: boolean;
  readonly workspaceApply?: boolean;
}

export interface AdapterLimits {
  readonly maxLifeMs: number;
  readonly maxExecMs: number;
  /** Minimum remaining lifetime for the shared pause and resume check. */
  readonly minPauseRemainingMs?: number;
}

export interface RunFnAdapter {
  readonly name: string;
  readonly capabilities: AdapterCapabilities;
  readonly limits: AdapterLimits;
  /** Each non-empty credential value in use. Expose rotations here before using a new value. */
  readonly secrets: readonly string[];
  create(options: AdapterCreateOptions, signal?: AbortSignal): Promise<AdapterMachine>;
  get(id: string): Promise<AdapterMachine | null>;
  list(metadata?: MachineMetadata): Promise<readonly AdapterMachine[]>;
  stop(id: string): Promise<void>;
  renew?(id: string, deadline: number): Promise<number>;
  exec?(id: string, options: AdapterExecOptions): Promise<{ exitCode: number }>;
  upload?(id: string, path: string, source: ReadableStream<Uint8Array>): Promise<void>;
  download?(id: string, path: string): Promise<ReadableStream<Uint8Array>>;
  archiveUpload?(id: string, target: string, source: ReadableStream<Uint8Array>, options?: CopyOptions): Promise<void>;
  archiveDownload?(id: string, source: string, options?: CopyOptions): Promise<ReadableStream<Uint8Array>>;
  /** Never shorten the hard deadline. Replays apply no change and return the deadline now in force. */
  extend?(id: string, options: ExtendMachineOptions): Promise<number>;
  forward?(id: string, options: PortForwardOptions): Promise<PortForward>;
  portUrl?(id: string, port: number, options: PortUrlOptions): Promise<MachinePortUrl>;
  /** Preserve any later deadline already confirmed for a persistent allocation. */
  pause?(id: string, deadline: number): Promise<AdapterMachine>;
  /** Preserve any later deadline already confirmed for a persistent allocation. */
  resume?(id: string, deadline: number): Promise<AdapterMachine>;
  createSnapshot?(id: string, options: SnapshotCreateOptions): Promise<AdapterSnapshot>;
  listSnapshots?(options: AdapterSnapshotPageOptions): Promise<AdapterSnapshotPage>;
  deleteSnapshot?(id: string): Promise<void>;
  applyService?(id: string, options: ServiceApplyOptions): Promise<ServiceStatus>;
  serviceStatus?(id: string): Promise<ServiceStatus>;
  /** Yield whole lines with stable cursors, and release a pending read on iterator return. */
  serviceLogs?(id: string, options: ServiceLogsOptions): AsyncIterable<ServiceLog>;
  applyWorkspace?(id: string, options: WorkspaceApplyOptions): Promise<WorkspaceStatus>;
  workspaceStatus?(id: string): Promise<WorkspaceStatus>;
}

export interface MachineFiles {
  write(path: string, source: Uint8Array | ReadableStream<Uint8Array>): Promise<void>;
  read(path: string): Promise<ReadableStream<Uint8Array>>;
  copyIn(localFolder: string, target: string, options?: CopyInOptions): Promise<void>;
  copyOut(source: string, localFolder: string, options?: CopyOptions): Promise<void>;
}

export interface MachineWorkspace {
  apply(options: WorkspaceApplyOptions): Promise<WorkspaceStatus>;
  status(): Promise<WorkspaceStatus>;
}

export interface ExtendMachineOptions {
  readonly operationId: string;
  readonly maxLifeMs: number;
}

export interface PortForwardOptions {
  readonly port: number;
  readonly signal?: AbortSignal;
}

export interface PortForward {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

export interface MachineService {
  apply(options: ServiceApplyOptions): Promise<ServiceStatus>;
  status(): Promise<ServiceStatus>;
  logs(options?: ServiceLogsOptions): AsyncIterable<ServiceLog>;
}

export interface ServiceApplyOptions {
  readonly operationId: string;
  readonly generation: number;
  readonly argv: readonly [string, ...string[]];
  /** Relative to the workspace. "." means the workspace root. */
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly port: number;
}

export interface ServiceStatus {
  readonly state: "idle" | "starting" | "running" | "failed";
  readonly bootId: string;
  readonly generation?: number;
  readonly launchId?: string;
  readonly port?: number;
}

export interface ServiceLogsOptions {
  readonly cursor?: string;
  readonly follow?: boolean;
  readonly signal?: AbortSignal;
}

/** Maximum length of the text in one service log record, in UTF-16 code units. */
export const MAX_SERVICE_LOG_LENGTH = 1_048_576;

/** A record contains whole lines from one stream, including their newlines.
 * A final line can omit its newline at stream end. Cut an oversized line at the size limit,
 * mark its record truncated and discard the rest of the line.
 */
export interface ServiceLog {
  readonly cursor: string;
  readonly stream: "stdout" | "stderr";
  readonly timestamp: number;
  readonly text: string;
  readonly truncated?: boolean;
}

export type SnapshotContents = "filesystem" | "filesystem-and-memory";

export interface SnapshotRef {
  readonly provider: string;
  readonly id: string;
}

export interface SnapshotInfo extends SnapshotRef {
  readonly name: string;
  readonly contents: SnapshotContents;
}

export interface SnapshotCreateOptions {
  readonly name: string;
}

export interface ListSnapshotsOptions {
  readonly provider: string;
  readonly prefix?: string;
}

export interface AdapterSnapshot {
  readonly id: string;
  readonly name: string;
}

export interface AdapterSnapshotPageOptions {
  readonly prefix?: string;
  readonly cursor?: string;
}

export interface AdapterSnapshotPage {
  readonly items: readonly AdapterSnapshot[];
  readonly nextCursor?: string;
}

export interface PortUrlOptions {
  readonly public?: boolean;
}

export interface MachinePortUrl {
  readonly url: string;
  readonly public: boolean;
  /**
   * Request headers a private address needs, such as an access token. Treat them as credentials.
   * The property is not enumerable, so logging or serializing the address leaves it out.
   */
  readonly headers?: Readonly<Record<string, string>>;
}
