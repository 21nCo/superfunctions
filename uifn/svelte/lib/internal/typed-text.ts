/**
 * Whose text a field holds. Text the app gave is the app's. Text typed while the app gives no value stays the field's
 * own, also when the app takes it (`bind:value` or `oninput`) and gives it back unchanged: a form reset takes it back.
 */
export class SvelteTypedText {
  #text: string | undefined;
  #given: unknown;
  /** The field a person typed in. */
  #edited: unknown;
  /** The app took the text away, during or after this reset. */
  #cleared: { reset: Event | undefined; field?: HTMLElement } | undefined;
  /** The last reset the app let through before `resetEvent`. */
  #earlierReset: Event | undefined;
  /** The value the part action applied last; it outlives an element the app swaps. */
  applied: unknown;
  /** The last form reset since the person typed, also one the app cancels. */
  resetEvent: Event | undefined;

  /** The field's own text. A reset takes it away, unless the app cancelled that reset. */
  get text(): string | undefined {
    return this.wasReset ? undefined : this.#text;
  }

  /** The last form reset since the person typed that the app did not cancel. */
  get lastReset(): Event | undefined {
    return this.resetEvent?.defaultPrevented ? this.#earlierReset : this.resetEvent;
  }

  get wasReset(): boolean {
    return this.lastReset !== undefined;
  }

  /** Whether the field must be empty, not on its default: the app took the text away, and no reset came after that. */
  get isCleared(): boolean {
    return this.#cleared !== undefined && [this.lastReset, this.resetEvent].includes(this.#cleared.reset);
  }

  wasClearedOn(field: HTMLElement): boolean {
    return this.isCleared && this.#cleared?.field === field;
  }

  noteClearApplied(field: HTMLElement): void {
    if (this.isCleared && this.#cleared) this.#cleared.field = field;
  }

  /** Whether a person typed in this element since the last reset, so that its text no longer follows its default. */
  isEdited(field: unknown): boolean {
    return this.#edited === field && !this.wasReset;
  }

  /** Whether the value the app gives is only the field's own text coming back. */
  isOwn(value: unknown): boolean {
    return value != null && String(value) === this.#text;
  }

  /** The person typed in `field`; `given` is what the app gave until then. */
  record(field: { value: string }, given: unknown): void {
    this.#text = given == null || this.isOwn(given) ? field.value : undefined;
    this.#edited = field;
    this.#cleared = undefined;
    this.#earlierReset = undefined;
    this.resetEvent = undefined;
  }

  /** The form is being reset; the app may still cancel it. */
  reset(event: Event): void {
    if (event === this.resetEvent) return;
    this.#earlierReset = this.lastReset;
    this.resetEvent = event;
  }

  /**
   * The app gives this value now. Another text, or taking a text away, ends the field's ownership. So does the same text
   * given after a reset: the reset took it from the field, and the app put it there.
   */
  follow(given: unknown): void {
    if (given === this.#given) return;
    if (given != null) {
      if (!this.isOwn(given) || this.wasReset) this.#text = undefined;
      this.#cleared = undefined;
    } else if (this.#given != null) {
      this.#text = undefined;
      this.#cleared = { reset: this.lastReset };
    }
    this.#given = given;
  }
}
