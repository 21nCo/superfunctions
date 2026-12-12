/**
 * Console reporter — colored pass/fail output per request with summary at end.
 */

import { createReportBoundary, WITHHELD } from "@apifn/core";
import pc from "picocolors";
import type { Collection, CollectionItem, RequestResult, RunOptions, RunReport, RunReporter } from "../../types.js";

export interface ConsoleReporterOptions {
  /** Whether to use color output (default: true) */
  color?: boolean;
  /** Custom write function (default: process.stdout.write) */
  write?: (text: string) => void;
}

function badge(status: RequestResult["status"], color: boolean): string {
  const c = {
    green: (s: string) => (color ? pc.green(s) : s),
    red: (s: string) => (color ? pc.red(s) : s),
    yellow: (s: string) => (color ? pc.yellow(s) : s),
    gray: (s: string) => (color ? pc.gray(s) : s),
  };
  switch (status) {
    case "passed":
      return c.green("✓ PASS");
    case "failed":
      return c.red("✗ FAIL");
    case "error":
      return c.red("✗ ERROR");
    case "skipped":
      return c.yellow("– SKIP");
  }
}

/** The name the runner gives a streamed record (runner.ts STREAMED_LABEL): its row waits for the final report. */
const STREAMED_NAME = `${WITHHELD} (in the final report)`;

export function createConsoleReporter(options: ConsoleReporterOptions = {}): RunReporter {
  const useColor = options.color ?? true;
  const write = options.write ?? ((text: string) => process.stdout.write(text));

  const c = {
    bold: (s: string) => (useColor ? pc.bold(s) : s),
    green: (s: string) => (useColor ? pc.green(s) : s),
    red: (s: string) => (useColor ? pc.red(s) : s),
    yellow: (s: string) => (useColor ? pc.yellow(s) : s),
    cyan: (s: string) => (useColor ? pc.cyan(s) : s),
    gray: (s: string) => (useColor ? pc.gray(s) : s),
    dim: (s: string) => (useColor ? pc.dim(s) : s),
  };

  // Every callback sanitizes at its own boundary, with one registry per run seeded from its own arguments.
  const boundary = createReportBoundary();
  /** Rows a direct caller's results printed as they completed. */
  let direct = 0;
  const row = (result: RequestResult): void => {
    const statusCode = result.statusCode ? ` ${result.statusCode}` : "";
    write(`  ${badge(result.status, useColor)}  ${result.method}${statusCode}  ${result.name}  ${c.dim(`${result.duration}ms`)}\n`);
    if (result.status === "failed" || result.status === "error") {
      if (result.error) write(`         ${c.red(result.error)}\n`);
      for (const assertion of result.assertions.filter((item) => !item.passed)) {
        const detail = assertion.expected !== undefined && assertion.actual !== undefined ? ` (expected: ${JSON.stringify(assertion.expected)}, actual: ${JSON.stringify(assertion.actual)})` : assertion.error ? ` (${assertion.error})` : "";
        write(`         ${c.red(`✗ ${assertion.name}${detail}`)}\n`);
      }
    }
    for (const warning of result.warnings ?? []) write(`         ${c.yellow(`⚠ ${warning}`)}\n`);
  };
  return {
    onStart(collection: Collection, options: RunOptions): void {
      const names = boundary.start(collection, options);
      direct = 0;
      write(`\n${c.bold("apifn test")} — ${c.cyan(names.collection)}\n`);
      write(`${c.dim(`Environment: ${names.environment}`)}\n\n`);
    },

    onRequestStart(item: CollectionItem): void {
      // No per-request start output (results show on complete); the item's request seeds the registry.
      boundary.item(item);
    },

    onRequestComplete(unsanitized: RequestResult): void {
      const result = boundary.result(unsanitized);
      // The runner's streamed record (fixed labels) prints nothing: its row comes from the final report in onComplete.
      // A direct caller's result prints its row now, and onComplete then prints only the summary.
      if (result.name === STREAMED_NAME) return;
      direct += 1;
      row(result);
    },

    onComplete(report: RunReport): void {
      const { summary, results } = boundary.report(report);
      const printed = direct;
      direct = 0;
      // A streamed record withholds the name and diagnostics a later request may reveal; the final report's are
      // printed here, one line per request.
      // Rows a direct caller already printed (the first ones, in order) are not printed again.
      const pending = results.slice(printed);
      if (pending.length > 0) write("\n");
      pending.forEach((result) => row(result));
      write("\n");
      write(`${"─".repeat(60)}\n`);
      write(`${c.bold("Results")}\n`);
      write(`  Total:   ${summary.total}\n`);
      write(`  ${c.green(`Passed:  ${summary.passed}`)}\n`);

      if (summary.failed > 0) {
        write(`  ${c.red(`Failed:  ${summary.failed}`)}\n`);
      } else {
        write(`  Failed:  ${summary.failed}\n`);
      }

      if (summary.errors > 0) {
        write(`  ${c.red(`Errors:  ${summary.errors}`)}\n`);
      } else {
        write(`  Errors:  ${summary.errors}\n`);
      }

      if (summary.skipped > 0) {
        write(`  ${c.yellow(`Skipped: ${summary.skipped}`)}\n`);
      } else {
        write(`  Skipped: ${summary.skipped}\n`);
      }

      write(`  Duration: ${summary.duration}ms\n`);
      write(`${"─".repeat(60)}\n`);

      const allPassed = summary.failed === 0 && summary.errors === 0;
      if (allPassed) {
        write(`\n${c.green(c.bold("All tests passed!"))}\n\n`);
      } else {
        write(`\n${c.red(c.bold(`${summary.failed + summary.errors} test(s) failed.`))}\n\n`);
      }
    },
  };
}
