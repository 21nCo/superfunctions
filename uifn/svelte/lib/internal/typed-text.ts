/**
 * Whose text a field holds. Text the app gave is the app's. Text typed while the app gives no value stays the field's
 * own, also when the app takes it (`bind:value` or `oninput`) and gives it back unchanged: a form reset takes it back.
 */
export class SvelteTypedText {
  #text: string | undefined;
  #given: unknown;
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

  /** Whether the value the app gives is only the field's own text coming back. */
  isOwn(value: unknown): boolean {
    return value != null && String(value) === this.#text;
  }

  /** The person typed `text`; `given` is what the app gave until then. */
  record(text: string, given: unknown): void {
    this.#text = given == null || this.isOwn(given) ? text : undefined;
    this.resetEvent = undefined;
  }

  /** The app gives this value now. Another text, or taking a text away, ends the field's ownership. */
  follow(given: unknown): void {
    if (!this.isOwn(given) && (given ?? this.#given) != null) this.#text = undefined;
    this.#given = given;
  }

  /** The app took the text and cleared it at once, so it never gives a value that goes away. */
  forget(): void {
    this.#text = undefined;
  }
}
