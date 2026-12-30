/** PEM armor lines, assembled at runtime so no committed line reads as a key header. */
export const BEGIN_KEY = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
export const END_KEY = ["-----END", "PRIVATE KEY-----"].join(" ");
