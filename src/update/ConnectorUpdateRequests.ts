// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/**
 * Decides when a request of the Nerva server may start the usual update check.
 *
 * @remarks
 * A request carries nothing: the check looks in the same signed feed, with the same signature and version rules, as
 * the one that runs every hour. A server can ask again and again, for example while no newer version exists, so one
 * request an hour counts, whatever its check ends with. The first hour begins with this process: an installation that
 * fails restarts it, and must not be repeated sooner than the hourly check would.
 */
export class ConnectorUpdateRequests {
    /** Time from the start of this process, and from each check the server asked for, until the next one. */
    public static readonly intervalMs: number = 3_600_000;
    #allowedAt: number;

    /**
     * @param start - Starts the usual check
     * @param now - A monotonic clock in milliseconds
     */
    public constructor(
        public readonly start: () => void,
        public readonly now: () => number = (): number => performance.now(),
    ) {
        this.#allowedAt = now() + ConnectorUpdateRequests.intervalMs;
    }

    /** Starts one check, or does nothing within the hour. */
    public request(): void {
        if (this.now() < this.#allowedAt) {
            return;
        }
        this.#allowedAt = this.now() + ConnectorUpdateRequests.intervalMs;
        this.start();
    }
}
