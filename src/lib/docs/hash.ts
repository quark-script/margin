/**
 * A 128-bit hash of bytes, the same on every device (crypto.subtle needs a secure page and is
 * async): its hex form, and its first 32 bits as a number.
 */
export function hash128(bytes: Uint8Array): [string, number] {
  const parts: number[] = [];
  for (const seed of [1, 2]) {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < bytes.length; i++) {
      h1 = Math.imul(h1 ^ bytes[i], 2654435761);
      h2 = Math.imul(h2 ^ bytes[i], 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    parts.push(h2 >>> 0, h1 >>> 0);
  }
  return [parts.map((n) => n.toString(16).padStart(8, "0")).join(""), parts[0]];
}
