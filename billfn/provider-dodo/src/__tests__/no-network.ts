globalThis.fetch = (input) => {
  const address = input instanceof Request ? input.url : String(input);
  throw new TypeError(`Unexpected network request to ${address}. Supply a test fetch implementation.`);
};
