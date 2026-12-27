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
  #cleared: { reset: Event | undefined } | undefined;
  /** The value the part action applied last; it outlives an element the app swaps. */
  applied: unknown;
  /** The last form reset since the person typed. */
  resetEvent: Event | undefined;

  /** The field's own text. A reset takes it away, unless the app cancelled that reset. */
  get text(): string | undefined {
    return this.wasReset ? undefined : this.#text;
  }

  get wasReset(): boolean {
    return this.resetEvent !== undefined && !this.resetEvent.defaultPrevented;
  }

  /** Whether the field must be empty, not on its default: the app took the text away, and no reset came after that. */
  get isCleared(): boolean {
    return this.#cleared !== undefined && (this.#cleared.reset === this.resetEvent || !this.wasReset);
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
    this.resetEvent = undefined;
  }

  /** The app gives this value now. Another text, or taking a text away, ends the field's ownership. */
  follow(given: unknown): void {
    if (given != null) {
      if (!this.isOwn(given)) this.#text = undefined;
      this.#cleared = undefined;
    } else if (this.#given != null) this.clear();
    this.#given = given;
  }

  /** The app took the text away. The part calls this when that happens at once, so no given value ever goes away. */
  clear(): void {
    this.#text = undefined;
    this.#cleared = { reset: this.resetEvent };
  }
}
