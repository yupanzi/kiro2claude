/**
 * AWS Event Stream uses CRC32 (ISO-HDLC, polynomial 0xEDB88320), same as the `crc-32` package.
 */

import CRC32 from 'crc-32';

/** Unsigned 32-bit CRC32. */
export function crc32(data: Buffer | Uint8Array): number {
  // CRC32.buf() returns a signed 32-bit integer; convert to unsigned with >>> 0
  return CRC32.buf(data as Uint8Array) >>> 0;
}
