/**
 * AWS Event Stream message frame parsing.
 *
 * ## Message Format
 *
 * ```
 * +──────────────+──────────────+──────────────+──────────+──────────+───────────+
 * | Total Length | Header Length| Prelude CRC  | Headers  | Payload  | Msg CRC   |
 * |   (4 bytes)  |   (4 bytes)  |   (4 bytes)  | (var)    | (var)    | (4 bytes) |
 * +──────────────+──────────────+──────────────+──────────+──────────+───────────+
 * ```
 *
 * - Total Length: total message length including itself (4 bytes)
 * - Header Length: length of the headers section
 * - Prelude CRC: CRC32 of the first 8 bytes (Total Length + Header Length)
 * - Headers: header data
 * - Payload: payload data (usually JSON)
 * - Message CRC: CRC32 of the entire message excluding the last 4 bytes
 */

import { crc32 } from './crc.js';
import { ParseException } from './error.js';
import { type Headers, parseHeaders } from './header.js';

/** Prelude fixed size (12 bytes) */
export const PRELUDE_SIZE = 12;

/** Minimum message size (Prelude + Message CRC) */
export const MIN_MESSAGE_SIZE = PRELUDE_SIZE + 4; // 16

/** Maximum message size limit (16 MB) */
export const MAX_MESSAGE_SIZE = 16 * 1024 * 1024;

export class Frame {
  public readonly headers: Headers;
  public readonly payload: Buffer;

  constructor(headers: Headers, payload: Buffer) {
    this.headers = headers;
    this.payload = payload;
  }

  messageType(): string | undefined {
    return this.headers.messageType();
  }

  eventType(): string | undefined {
    return this.headers.eventType();
  }

  payloadAsJson<T = unknown>(): T {
    try {
      return JSON.parse(this.payload.toString('utf-8')) as T;
    } catch (cause) {
      throw new ParseException({
        type: 'PayloadDeserialize',
        cause: cause instanceof Error ? cause : new Error(String(cause)),
      });
    }
  }

  payloadAsStr(): string {
    return this.payload.toString('utf-8');
  }
}

export interface FrameParseResult {
  frame: Frame;
  consumed: number;
}

/**
 * Stateless: buffering lives in EventStreamDecoder. Returns undefined if the frame is incomplete;
 * throws ParseException on CRC mismatch or invalid data.
 */
export function parseFrame(buffer: Buffer): FrameParseResult | undefined {
  if (buffer.length < PRELUDE_SIZE) {
    return undefined;
  }

  const totalLength = buffer.readUInt32BE(0);
  const headerLength = buffer.readUInt32BE(4);
  const preludeCrc = buffer.readUInt32BE(8);

  if (totalLength < MIN_MESSAGE_SIZE) {
    throw new ParseException({
      type: 'MessageTooSmall',
      length: totalLength,
      min: MIN_MESSAGE_SIZE,
    });
  }

  if (totalLength > MAX_MESSAGE_SIZE) {
    throw new ParseException({
      type: 'MessageTooLarge',
      length: totalLength,
      max: MAX_MESSAGE_SIZE,
    });
  }

  if (buffer.length < totalLength) {
    return undefined;
  }

  const actualPreludeCrc = crc32(buffer.subarray(0, 8));
  if (actualPreludeCrc !== preludeCrc) {
    throw new ParseException({
      type: 'PreludeCrcMismatch',
      expected: preludeCrc,
      actual: actualPreludeCrc,
    });
  }

  const messageCrc = buffer.readUInt32BE(totalLength - 4);

  const actualMessageCrc = crc32(buffer.subarray(0, totalLength - 4));
  if (actualMessageCrc !== messageCrc) {
    throw new ParseException({
      type: 'MessageCrcMismatch',
      expected: messageCrc,
      actual: actualMessageCrc,
    });
  }

  const headersStart = PRELUDE_SIZE;
  const headersEnd = headersStart + headerLength;

  if (headersEnd > totalLength - 4) {
    throw new ParseException({
      type: 'HeaderParseFailed',
      message: 'Header length exceeds message boundary',
    });
  }

  const headers = parseHeaders(buffer.subarray(headersStart, headersEnd), headerLength);

  // subarray shares memory with the source buffer; each Frame is consumed within one
  // decodeAll() iteration, so it never outlives the buffer.
  const payloadStart = headersEnd;
  const payloadEnd = totalLength - 4;
  const payload = buffer.subarray(payloadStart, payloadEnd);

  return {
    frame: new Frame(headers, payload),
    consumed: totalLength,
  };
}
