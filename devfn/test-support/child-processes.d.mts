import type { ChildProcess } from "node:child_process";

export declare function stopChild(child: ChildProcess): Promise<void>;
export declare function spawnSleeper(registerCleanup?: (cleanup: () => Promise<void>) => void, script?: string): ChildProcess;
