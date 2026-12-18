/**
 * Work accounting for one redaction context: every scanner step is counted, so a test can prove the work stays
 * linear in the input, and a hostile input cannot make one operation run unbounded.
 */

export class WorkLimitError extends Error {
  constructor() {
    super("redaction work limit exceeded");
    this.name = "WorkLimitError";
  }
}

export class Work {
  count = 0;

  constructor(private readonly limit: number) {}

  step(amount = 1): void {
    this.count += amount;
    if (this.count > this.limit) throw new WorkLimitError();
  }
}
