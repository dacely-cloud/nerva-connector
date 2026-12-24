// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { randomInt } from 'node:crypto';

/** How one connection ended, as far as the pause before the next one depends on it. */
export interface ConnectorConnectionEnd {
    /** This computer had signed in on that connection. */
    readonly signedIn: boolean;
    /** Nerva was not there to answer: no connection opened, and nothing refused this computer. */
    readonly away: boolean;
    /** The connection was given up as slow, to be replaced at once on a fresh path. */
    readonly degraded: boolean;
    /** How long the attempt and its connection lasted. */
    readonly lastedMs: number;
}

/**
 * The pause before the next connection.
 *
 * @remarks
 * It doubles from half a second to 30 seconds. A restart of Nerva takes less than half a minute, and
 * by then the pause would have grown past it, so a computer that had been connected stays with short
 * pauses for the first minute while nobody answers. They are random, so that many computers do not
 * come back at the same moment. An answer that is not a sign-in ends the short pauses: a refused or
 * blocked computer waits as long as it always did.
 */
export class ConnectorReconnect {
    /** A connection that lasted this long had been up; a shorter one counts as another failure. */
    static readonly #steadyMs: number = 30000;
    static readonly #returnMs: number = 60000;
    static readonly #shortMs: number = 1000;
    #failures: number = 0;
    #returnUntil: number = Number.NEGATIVE_INFINITY;

    /** Connections in a row that did not last. */
    public get failures(): number {
        return this.#failures;
    }

    /**
     * Milliseconds to wait before the next connection.
     *
     * @param end - How the last one ended
     * @param now - A monotonic time in milliseconds
     */
    public next(end: ConnectorConnectionEnd, now: number): number {
        if (end.degraded) {
            this.#failures = 0;
            return 0;
        }
        if (end.lastedMs > ConnectorReconnect.#steadyMs) {
            this.#failures = 0;
            if (end.signedIn) {
                this.#returnUntil = now + ConnectorReconnect.#returnMs;
            }
        } else {
            this.#failures = Math.min(7, this.#failures + 1);
        }
        if (!end.away && !end.signedIn) {
            this.#returnUntil = Number.NEGATIVE_INFINITY;
        }
        if (now < this.#returnUntil && this.#failures > 1) {
            this.#failures = 1;
            return ConnectorReconnect.#shortMs + randomInt(ConnectorReconnect.#shortMs);
        }
        return Math.min(30000, 250 * 2 ** this.#failures) + randomInt(250);
    }
}
