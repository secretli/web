import { type ScryptOptions, scrypt } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify<Uint8Array, Uint8Array, number, ScryptOptions, Buffer>(scrypt);

/**
 * Node's own scrypt in the place of the one the format library brings, for the
 * unit tests alone (vite.config.ts): the same function, but the library's
 * takes seconds for one password when coverage is measured.
 */
export async function scryptAsync(
  password: Uint8Array,
  salt: Uint8Array,
  { N, r, p, dkLen = 32 }: { N: number; r: number; p: number; dkLen?: number },
): Promise<Uint8Array> {
  // Node refuses what needs more than 32 MiB unless told otherwise.
  return new Uint8Array(await derive(password, salt, dkLen, { N, r, p, maxmem: 256 * N * r }));
}
