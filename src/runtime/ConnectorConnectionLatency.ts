// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** Why this side ends a socket on a slow path: its own slow round trips against this computer's usual ones. */
export interface ConnectorConnectionDegradation {
    /** The consecutive round trips that exceeded the threshold, oldest first, in milliseconds. */
    readonly samplesMs: readonly number[];
    /** This computer's usual round trip, or null before enough of them were seen. */
    readonly baselineMs: number | null;
    /** The round trip above which a sample counted as slow. */
    readonly thresholdMs: number;
}

/**
 * Sign-in round trips of this connector's sockets, compared with its recent ones.
 *
 * @remarks
 * A round trip runs from sending a hello to receiving its challenge, at sign-in and every renewal, so it needs no
 * clock agreement. A socket whose round trips stay several times above this computer's usual ones is on a degraded
 * path, where every relayed operation costs seconds while a new connection usually takes a healthy route. Nerva
 * applies the same rule from its side; this side catches the case where Nerva's close never arrives. A socket is
 * ended at most once per {@link ConnectorConnectionLatency.replaceIntervalMs}, so a link that is slow everywhere is
 * not reconnected over and over, and a lasting change moves the baseline.
 */
export class ConnectorConnectionLatency {
    /** Slow samples in a row before a socket is ended. */
    public static readonly consecutive: number = 3;
    /** No sample under this is slow, however fast this computer usually answers. */
    public static readonly floorMs: number = 1500;
    /** A sample is slow above this multiple of the usual round trip. */
    public static readonly factor: number = 4;
    /** A sample is slow above this before enough samples exist for a baseline. */
    public static readonly unknownMs: number = 3000;
    /** Samples needed before their median is the baseline. */
    public static readonly baselineSamples: number = 5;
    /** Shortest time between two sockets ended for being slow. */
    public static readonly replaceIntervalMs: number = 300_000;
    static readonly #kept: number = 16;
    readonly #history: number[] = [];
    readonly #slow: number[] = [];
    #replacedAt: number | null = null;

    /**
     * Records one round trip of the current socket.
     *
     * @param ms - Milliseconds from sending a hello to receiving its challenge
     * @param now - The monotonic time of the sample, in milliseconds
     * @returns The evidence when the socket should be replaced, else null
     */
    public sample(ms: number, now: number): ConnectorConnectionDegradation | null {
        const baselineMs: number | null =
            this.#history.length >= ConnectorConnectionLatency.baselineSamples
                ? ConnectorConnectionLatency.#median(this.#history)
                : null;
        const thresholdMs: number =
            baselineMs === null
                ? ConnectorConnectionLatency.unknownMs
                : Math.max(
                      ConnectorConnectionLatency.floorMs,
                      ConnectorConnectionLatency.factor * baselineMs,
                  );
        this.#history.push(ms);
        if (this.#history.length > ConnectorConnectionLatency.#kept) {
            this.#history.shift();
        }
        if (ms <= thresholdMs) {
            this.#slow.length = 0;
            return null;
        }
        this.#slow.push(ms);
        if (
            this.#slow.length < ConnectorConnectionLatency.consecutive ||
            (this.#replacedAt !== null &&
                now - this.#replacedAt < ConnectorConnectionLatency.replaceIntervalMs)
        ) {
            return null;
        }
        this.#replacedAt = now;
        const samplesMs: readonly number[] = Object.freeze([...this.#slow]);
        this.#slow.length = 0;
        return { samplesMs, baselineMs, thresholdMs };
    }

    /** A new socket starts its own run of slow samples. */
    public reset(): void {
        this.#slow.length = 0;
    }

    static #median(values: readonly number[]): number {
        const sorted: readonly number[] = [...values].sort(
            (left: number, right: number): number => left - right,
        );
        return sorted[Math.floor(sorted.length / 2)] ?? 0;
    }
}
