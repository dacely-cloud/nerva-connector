// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { ConnectorActivityView } from '../runtime/ConnectorActivity.js';

/** What the wait asks about this computer. */
export interface ConnectorUpdateWaitOptions {
    /** Reports the start and end of every request and program. */
    readonly activity: Pick<ConnectorActivityView, 'subscribe'>;
    /** Whether something runs, terminals aside; read every second. */
    readonly busy: () => boolean;
    /** Calls its argument in the same step in which nothing runs, terminals included. */
    readonly whenIdle: (take: () => boolean) => Promise<boolean>;
    /** Ends the admission of new work and lets the update install. */
    readonly install: () => void;
    /** A monotonic clock in milliseconds. */
    readonly now?: () => number;
}

/**
 * Lets a ready update install once nothing has run for a short while.
 *
 * @remarks
 * There is no time limit: a job that never ends keeps the update waiting, and `/update` installs it at once. The
 * short quiet time keeps the steps of one task together, whose requests follow each other with small gaps.
 */
export class ConnectorUpdateWait implements Disposable {
    /** Nothing may have run for this long. */
    public static readonly quietMs: number = 10_000;
    static readonly #everyMs: number = 1000;
    readonly #timer: NodeJS.Timeout;
    readonly #unsubscribe: () => void;
    readonly #now: () => number;
    #worked: number;
    #asking: boolean = false;
    #ended: boolean = false;

    /** Begins to wait; the quiet time starts now. */
    public constructor(public readonly options: ConnectorUpdateWaitOptions) {
        this.#now = options.now ?? ((): number => performance.now());
        this.#worked = this.#now();
        this.#unsubscribe = options.activity.subscribe((): void => {
            this.#worked = this.#now();
        });
        this.#timer = setInterval((): void => {
            void this.#look();
        }, ConnectorUpdateWait.#everyMs);
    }

    /** Stops waiting without installing. */
    public [Symbol.dispose](): void {
        this.#ended = true;
        clearInterval(this.#timer);
        this.#unsubscribe();
    }

    get #quiet(): boolean {
        return this.#now() - this.#worked >= ConnectorUpdateWait.quietMs;
    }

    async #look(): Promise<void> {
        if (this.options.busy()) {
            this.#worked = this.#now();
        }
        if (this.#asking || !this.#quiet) {
            return;
        }
        this.#asking = true;
        try {
            const taken: boolean = await this.options.whenIdle((): boolean => {
                if (this.#ended || !this.#quiet) {
                    return false;
                }
                this[Symbol.dispose]();
                this.options.install();
                return true;
            });
            if (!taken) {
                this.#worked = this.#now();
            }
        } finally {
            this.#asking = false;
        }
    }
}
