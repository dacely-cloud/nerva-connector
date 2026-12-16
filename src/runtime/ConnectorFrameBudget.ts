// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/**
 * A token bucket for frames received on one socket: a long-run rate with a burst.
 *
 * @remarks
 * The bucket starts full and refills continuously at its rate up to its burst, so frames a network stall bunched up
 * are admitted while the burst covers them, and over any longer span no more than the rate gets through.
 */
export class ConnectorFrameBudget {
    readonly #perMs: number;
    readonly #burst: number;
    #tokens: number;
    #refilledAtMs: number;

    /**
     * @param perSecond - Frames per second admitted over the long run
     * @param burstMs - How long the burst lasts at that rate: the bucket holds `perSecond × burstMs / 1000` frames
     * @param nowMs - The current time on a monotonic millisecond clock
     */
    public constructor(perSecond: number, burstMs: number, nowMs: number) {
        if (
            !Number.isInteger(perSecond) ||
            perSecond < 1 ||
            !Number.isInteger(burstMs) ||
            burstMs < 1000
        ) {
            throw new RangeError(
                'A frame budget needs a whole positive rate and a burst of at least one second',
            );
        }
        this.#perMs = perSecond / 1000;
        this.#burst = Math.ceil(this.#perMs * burstMs);
        this.#tokens = this.#burst;
        this.#refilledAtMs = nowMs;
    }

    /** Frames the bucket admits at once when full. */
    public get burst(): number {
        return this.#burst;
    }

    /**
     * Admits one frame at `nowMs`.
     *
     * @returns False when the bucket is empty; the frame is then over budget and takes no token
     */
    public take(nowMs: number): boolean {
        if (nowMs > this.#refilledAtMs) {
            this.#tokens = Math.min(
                this.#burst,
                this.#tokens + (nowMs - this.#refilledAtMs) * this.#perMs,
            );
            this.#refilledAtMs = nowMs;
        }
        if (this.#tokens < 1) {
            return false;
        }
        this.#tokens -= 1;
        return true;
    }
}
