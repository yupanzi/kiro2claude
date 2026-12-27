/**
 * AWS Event Stream stateful decoder with error recovery.
 *
 * ## State Machine
 *
 * ```
 * +─────────────────+
 * |      Ready      |  (initial, ready to receive data)
 * +────────┬────────+
 *          | feed() provides data
 *          v
 * +─────────────────+
 * |     Parsing     |  decode() attempts parse
 * +────────┬────────+
 *          |
 *     +────+────────────+
 *     v                 v
 *  [success]         [failure]
 *     |                 |
 *     v                 +-> errorCount++
 * +─────────+           |
 * |  Ready  |           +-> errorCount < maxErrors?
 * +─────────+           |    YES -> Recovering -> Ready
 *                       |    NO  v
 *                  +────────────+
 *                  |   Stopped  | (terminal state)
 *                  +────────────+
 * ```
 */

import { type ParseError, ParseException } from './error.js';
import { type Frame, PRELUDE_SIZE, parseFrame } from './frame.js';

/**
 * 16 MB. The length field allows 4 GB frames, but Kiro frames stay well under 1 MB;
 * this bounds memory for runaway streams.
 */
export const DEFAULT_MAX_BUFFER_SIZE = 16 * 1024 * 1024;

/** Default maximum consecutive errors before the decoder enters Stopped. */
export const DEFAULT_MAX_ERRORS = 5;

/** 8 KB: most Kiro chunks fit without a grow cycle. */
export const DEFAULT_BUFFER_CAPACITY = 8192;

/** Shared zero-length chunk used by drainAll() to nudge Recovering -> Ready. */
const EMPTY_CHUNK = Buffer.alloc(0);

export enum DecoderState {
  Ready = 'Ready',
  Parsing = 'Parsing',
  /** Skipping corrupt data after an error. */
  Recovering = 'Recovering',
  /** Too many consecutive errors (terminal). */
  Stopped = 'Stopped',
}

export class EventStreamDecoder {
  /** Unprocessed data; `offset` marks the consumed prefix. */
  private buffer: Buffer;
  private offset: number;
  private state: DecoderState;
  private framesDecoded: number;
  /** Consecutive errors. */
  private errorCount: number;
  private maxErrors: number;
  private maxBufferSize: number;
  /** Bytes skipped during recovery (debugging). */
  private bytesSkipped: number;
  /** Recovery may salvage metering, but cannot make a damaged response whole. */
  private firstError: ParseException | undefined;

  constructor(capacity: number = DEFAULT_BUFFER_CAPACITY) {
    this.buffer = Buffer.alloc(0);
    this.offset = 0;
    this.state = DecoderState.Ready;
    this.framesDecoded = 0;
    this.errorCount = 0;
    this.maxErrors = DEFAULT_MAX_ERRORS;
    this.maxBufferSize = DEFAULT_MAX_BUFFER_SIZE;
    this.bytesSkipped = 0;
  }

  getState(): DecoderState {
    return this.state;
  }

  getFramesDecoded(): number {
    return this.framesDecoded;
  }

  getBufferedLength(): number {
    return this.buffer.length - this.offset;
  }

  /**
   * A normal HTTP EOF must fall on a frame boundary: leftover bytes at EOF prove truncation
   * and must not be silently discarded. Call after the final drainAll(). No Metering/metadata
   * tail frame is required.
   */
  assertComplete(): void {
    if (this.firstError) throw this.firstError;
    const available = this.getBufferedLength();
    if (available === 0) return;
    throw new ParseException({
      type: 'Incomplete',
      needed: available < PRELUDE_SIZE ? PRELUDE_SIZE : this.buffer.readUInt32BE(this.offset),
      available,
    });
  }

  getBytesSkipped(): number {
    return this.bytesSkipped;
  }

  /** @throws ParseException (BufferOverflow) if the buffer would exceed maxBufferSize */
  feed(data: Buffer | Uint8Array): void {
    const remaining = this.buffer.length - this.offset;
    const incoming = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const newSize = remaining + incoming.length;

    if (newSize > this.maxBufferSize) {
      const error = new ParseException({
        type: 'BufferOverflow',
        size: newSize,
        max: this.maxBufferSize,
      });
      this.firstError ??= error;
      throw error;
    }

    if (remaining === 0) {
      this.buffer = incoming;
      this.offset = 0;
    } else if (this.offset > 0) {
      const remainingBuf = this.buffer.subarray(this.offset);
      this.buffer = Buffer.concat([remainingBuf, incoming]);
      this.offset = 0;
    } else {
      this.buffer = Buffer.concat([this.buffer, incoming]);
    }

    if (this.state === DecoderState.Recovering) {
      this.state = DecoderState.Ready;
    }
  }

  /** Returns undefined if data is incomplete; throws ParseException on decode errors. */
  decode(): Frame | undefined {
    if (this.state === DecoderState.Stopped) {
      throw new ParseException({
        type: 'TooManyErrors',
        count: this.errorCount,
        lastError: 'Decoder stopped',
      });
    }

    const remaining = this.buffer.length - this.offset;
    if (remaining === 0) {
      this.state = DecoderState.Ready;
      return undefined;
    }

    this.state = DecoderState.Parsing;

    const view = this.buffer.subarray(this.offset);

    try {
      const result = parseFrame(view);

      if (result === undefined) {
        this.state = DecoderState.Ready;
        return undefined;
      }

      this.offset += result.consumed;
      this.state = DecoderState.Ready;
      this.framesDecoded += 1;
      this.errorCount = 0;
      return result.frame;
    } catch (e) {
      if (!(e instanceof ParseException)) {
        throw e;
      }

      this.firstError ??= e;
      this.errorCount += 1;
      const errorMsg = e.message;

      if (this.errorCount >= this.maxErrors) {
        this.state = DecoderState.Stopped;
        throw new ParseException({
          type: 'TooManyErrors',
          count: this.errorCount,
          lastError: errorMsg,
        });
      }

      this.tryRecover(e.parseError);
      this.state = DecoderState.Recovering;
      throw e;
    }
  }

  /** Decodes until data runs out or the first error, which is collected and stops iteration. */
  decodeAll(): Array<{ frame: Frame } | { error: ParseException }> {
    const results: Array<{ frame: Frame } | { error: ParseException }> = [];

    while (true) {
      if (this.state === DecoderState.Stopped || this.state === DecoderState.Recovering) {
        break;
      }

      try {
        const frame = this.decode();
        if (frame === undefined) {
          break;
        }
        results.push({ frame });
      } catch (e) {
        if (e instanceof ParseException) {
          results.push({ error: e });
          break;
        }
        throw e;
      }
    }

    return results;
  }

  /**
   * Like {@link decodeAll}, but resumes past recoverable errors (empty feed clears Recovering)
   * until the buffer is exhausted or the decoder Stops.
   *
   * Needed on a fully-buffered body: decodeAll() alone abandons every frame after the first
   * recoverable error, including the billed tail Metering frame. Safe when streaming too:
   * it only self-feeds while Recovering, never on an incomplete frame.
   */
  drainAll(): Array<{ frame: Frame } | { error: ParseException }> {
    const all: Array<{ frame: Frame } | { error: ParseException }> = [];
    while (true) {
      for (const result of this.decodeAll()) all.push(result);
      if (this.state !== DecoderState.Recovering) break;
      // feed() clears Recovering; tryRecover() already moved offset past the corrupt data.
      this.feed(EMPTY_CHUNK);
    }
    return all;
  }

  /**
   * - Prelude-phase errors (CRC mismatch, bad length): skip 1 byte to rescan for a boundary
   * - Data-phase errors (message CRC, header parse): skip the whole frame
   */
  private tryRecover(error: ParseError): void {
    const remaining = this.buffer.length - this.offset;
    if (remaining === 0) {
      return;
    }

    switch (error.type) {
      // Boundary may be misaligned.
      case 'PreludeCrcMismatch':
      case 'MessageTooSmall':
      case 'MessageTooLarge': {
        this.offset += 1;
        this.bytesSkipped += 1;
        break;
      }

      // Boundary is correct but data is corrupt.
      case 'MessageCrcMismatch':
      case 'HeaderParseFailed': {
        if (remaining >= PRELUDE_SIZE) {
          const view = this.buffer.subarray(this.offset);
          const totalLength = view.readUInt32BE(0);

          if (totalLength >= 16 && totalLength <= remaining) {
            this.offset += totalLength;
            this.bytesSkipped += totalLength;
            break;
          }
        }

        // Frame length unknown: byte-by-byte.
        this.offset += 1;
        this.bytesSkipped += 1;
        break;
      }

      default: {
        this.offset += 1;
        this.bytesSkipped += 1;
        break;
      }
    }
  }
}
