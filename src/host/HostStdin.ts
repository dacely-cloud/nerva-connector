// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { HostStdinError, HostStdinFailure } from './HostStdinError.js';
import type { HostTurnQueue } from './HostTurnQueue.js';

/**
 * Writes bytes to one handle's stdin in its turn.
 *
 * @throws {HostStdinError} `closed` when stdin is closed because the process ended or is being stopped; anything
 * else it throws is a failed write
 */
export type HostStdinWriter = (bytes: Buffer, end: boolean) => Promise<void>;

/**
 * Delivers stdin to one process handle exactly once by absolute offset.
 *
 * @remarks
 * Offsets count only bytes given here, so a stdio channel that replaces an earlier one on the same handle continues
 * where it stopped, while durable `process_write` bytes keep their own unnumbered path and move no offset. Bytes
 * before the admitted offset are duplicates and write nothing, an overlap writes only its new suffix, and bytes that
 * start after the admitted offset are a gap that is refused before anything is written. Admission happens when
 * `write` is called; the bytes then reach stdin in admission order, in the handle's own turn queue. The written
 * offset moves only after a write succeeded, so a write whose outcome is unknown is never counted, and once one
 * failed no later byte is written, since it could no longer follow the bytes before it exactly.
 */
export class HostStdin {
    #admitted: bigint = 0n;
    #written: bigint = 0n;
    #end: bigint | null = null;
    #failure: HostStdinFailure | null = null;

    /**
     * @param turns - The handle's queue that orders every stdin write
     * @param writer - Writes one admitted suffix
     */
    public constructor(
        public readonly turns: HostTurnQueue,
        public readonly writer: HostStdinWriter,
    ) {}

    /** Every stdin byte before this offset was written. */
    public get offset(): bigint {
        return this.#written;
    }

    /**
     * Admits bytes that start at an absolute stdin offset.
     *
     * @param offset - Where `bytes` start in this handle's stdin
     * @param bytes - The bytes; empty only together with `end`
     * @param end - Close stdin after `bytes`
     * @returns The written offset once these bytes and every byte admitted before them were written; a duplicate
     * resolves when the bytes it repeats were written
     * @throws {HostStdinError} Synchronously, before any write: `gap` when `offset` is after the admitted offset,
     * `conflict` when the bytes contradict an admitted end, or the failure that ended earlier writes
     */
    public write(offset: bigint, bytes: Buffer, end: boolean): Promise<bigint> {
        if (this.#failure !== null) {
            throw this.#refusal();
        }
        if (offset < 0n || offset > this.#admitted) {
            throw new HostStdinError(
                HostStdinFailure.Gap,
                'Stdin bytes start after the last admitted offset',
            );
        }
        const last: bigint = offset + BigInt(bytes.length);
        if (this.#end !== null) {
            if (last > this.#end || (end && last !== this.#end)) {
                throw new HostStdinError(
                    HostStdinFailure.Conflict,
                    'Stdin bytes follow the admitted end of input',
                );
            }
            return this.#settled();
        }
        if (last < this.#admitted || (last === this.#admitted && !end)) {
            if (end) {
                throw new HostStdinError(
                    HostStdinFailure.Conflict,
                    'Stdin cannot end before bytes it already admitted',
                );
            }
            return this.#settled();
        }
        const fresh: Buffer = bytes.subarray(Number(this.#admitted - offset));
        this.#admitted = last;
        if (end) {
            this.#end = last;
        }
        return this.turns.run(async (): Promise<bigint> => {
            if (this.#failure !== null) {
                throw this.#refusal();
            }
            try {
                await this.writer(fresh, end);
            } catch (caught: unknown) {
                const failure: HostStdinFailure =
                    caught instanceof HostStdinError && caught.failure === HostStdinFailure.Closed
                        ? HostStdinFailure.Closed
                        : HostStdinFailure.Broken;
                this.#failure = failure;
                throw new HostStdinError(failure, 'Stdin bytes could not be written', {
                    cause: caught,
                });
            }
            this.#written = last;
            return last;
        });
    }

    /** Resolves with the written offset after every earlier admitted write has settled. */
    #settled(): Promise<bigint> {
        return this.turns.run((): Promise<bigint> => Promise.resolve(this.#written));
    }

    #refusal(): HostStdinError {
        return this.#failure === HostStdinFailure.Closed
            ? new HostStdinError(HostStdinFailure.Closed, 'Stdin is closed')
            : new HostStdinError(
                  HostStdinFailure.Broken,
                  'An earlier stdin write failed, so later bytes cannot follow it exactly',
              );
    }
}
