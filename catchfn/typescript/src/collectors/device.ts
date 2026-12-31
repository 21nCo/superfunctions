/** Device and environment information, read when a report is captured. */
export interface DeviceInfo {
  userAgent?: string;
  platform?: string;
  language?: string;
  screenResolution?: string;
  viewportSize?: string;
  timezone?: string;
  nodeVersion?: string;
  memoryUsage?: { rss: number; heapTotal: number; heapUsed: number; external: number };
}

interface Runtime {
  navigator?: { userAgent?: string; platform?: string; language?: string };
  screen?: { width: number; height: number };
  window?: { innerWidth: number; innerHeight: number };
  process?: { platform?: string; version?: string; versions?: { node?: string }; memoryUsage?: () => NonNullable<DeviceInfo["memoryUsage"]> };
}

export class DeviceCollector {
  static collect(): DeviceInfo {
    const { navigator, screen, window, process } = globalThis as unknown as Runtime;
    const info: DeviceInfo = {};
    if (navigator) {
      info.userAgent = navigator.userAgent;
      info.platform = navigator.platform;
      info.language = navigator.language;
      if (screen) info.screenResolution = `${screen.width}x${screen.height}`;
      if (window) info.viewportSize = `${window.innerWidth}x${window.innerHeight}`;
    }
    // Bundlers give browsers a `process` stand-in; only Node's has a Node version.
    if (process?.versions?.node) {
      info.platform = process.platform;
      info.nodeVersion = process.version;
      if (process.memoryUsage) {
        const { rss, heapTotal, heapUsed, external } = process.memoryUsage();
        info.memoryUsage = { rss, heapTotal, heapUsed, external };
      }
    }
    try {
      info.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      /* A runtime without Intl has no time zone to report. */
    }
    return info;
  }
}
