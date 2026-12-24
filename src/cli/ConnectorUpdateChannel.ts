// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type {
    ConnectorUpdateLink,
    ConnectorUpdateLinkObserver,
} from '../update/ConnectorUpdateLink.js';
import { ConnectorUpdateMessage, ConnectorUpdateStatus } from '../update/ConnectorUpdateMessage.js';
import type { ConnectorUpdateOwner } from '../update/ConnectorUpdateOwner.js';
import { ConnectorUpdateParent } from '../update/ConnectorUpdateParent.js';
import { ConnectorUpdateRequests } from '../update/ConnectorUpdateRequests.js';
import { WindowsUpdatePipe } from '../windows/WindowsUpdatePipe.js';

/** What the channel asks of the console application. */
export interface ConnectorUpdateChannelOptions {
    /** Draws the rows of a status, taken only from the fixed status catalog. */
    readonly report: (rows: readonly string[]) => void;
    /** A ready update begins to wait for the running work, or no longer waits. */
    readonly waiting: (waiting: boolean) => void;
    /** Ends the admission of new work, at once and in this step. */
    readonly release: () => void;
    /** Admits work again after an installation that did not happen. */
    readonly resume: () => void;
    /** The supervisor this console belongs to is gone. */
    readonly closed: () => void;
    /** A monotonic clock in milliseconds for the server's requests. */
    readonly now?: () => number;
}

/**
 * The console asks its installed supervisor to check, and tells it when a ready update may install.
 *
 * @remarks
 * Release keys, downloads and program writes stay with the supervisor. A ready update waits until the console says
 * that nothing runs; `/update` says so at once. Checks nobody at this computer asked for stay silent unless one
 * installs.
 */
export class ConnectorUpdateChannel implements ConnectorUpdateOwner, Disposable {
    /** What the Nerva server may ask of this channel. */
    public readonly requests: ConnectorUpdateRequests;
    readonly #options: ConnectorUpdateChannelOptions;
    readonly #link: ConnectorUpdateLink | null;
    /** A check runs or its update waits, whoever asked for it. */
    #running: boolean = false;
    /** The person sees what happens: they asked, or an installation began. */
    #shown: boolean = false;
    /** An update is ready and work may still run. */
    #waiting: boolean = false;
    /** Admission of new work has ended for the installation. */
    #released: boolean = false;

    /**
     * @param options - The console application's side
     * @param open - Opens the channel to the supervisor
     */
    public constructor(
        options: ConnectorUpdateChannelOptions,
        open: (observer: ConnectorUpdateLinkObserver) => ConnectorUpdateLink | null = (
            observer: ConnectorUpdateLinkObserver,
        ): ConnectorUpdateLink | null => ConnectorUpdateChannel.#open(observer),
    ) {
        this.#options = options;
        this.requests = new ConnectorUpdateRequests((): void => {
            if (this.available && !this.#running) {
                this.#start();
            }
        }, options.now);
        this.#link = open({
            received: (status: ConnectorUpdateStatus): void => this.#receive(status),
            closed: (): void => this.#closed(),
        });
    }

    /** Whether an installed supervisor can be asked. */
    public get available(): boolean {
        return this.#link?.open === true;
    }

    /** Whether a ready update waits for the running work. */
    public get waiting(): boolean {
        return this.#waiting;
    }

    /** The server's request to look for an update. */
    public request(): void {
        this.requests.request();
    }

    /** The person asks: looks for an update, or installs the one that waits, without waiting for running work. */
    public check(): void {
        if (!this.available) {
            throw new Error('Automatic updates require the installed connector launcher');
        }
        this.#shown = true;
        if (this.#waiting) {
            this.install();
            return;
        }
        this.#show(ConnectorUpdateStatus.Checking);
        if (!this.#running) {
            this.#start();
        }
    }

    /** Ends the admission of new work and lets the waiting update install. */
    public install(): void {
        if (!this.#waiting) {
            return;
        }
        this.#settle();
        this.#released = true;
        this.#options.release();
        this.#send(ConnectorUpdateStatus.Free);
    }

    /** Detaches this console from its supervisor. */
    public [Symbol.dispose](): void {
        this.#link?.[Symbol.dispose]();
    }

    static #open(observer: ConnectorUpdateLinkObserver): ConnectorUpdateLink | null {
        const pipe: string | null = WindowsUpdatePipe.find();
        return pipe === null
            ? ConnectorUpdateParent.open(observer)
            : new WindowsUpdatePipe(pipe, observer);
    }

    #start(): void {
        this.#running = true;
        this.#send(ConnectorUpdateStatus.Check);
    }

    #send(status: ConnectorUpdateStatus): void {
        this.#link?.send(status, (): void => this.#receive(ConnectorUpdateStatus.Failed));
    }

    #receive(status: ConnectorUpdateStatus): void {
        switch (status) {
            case ConnectorUpdateStatus.Check:
            case ConnectorUpdateStatus.Free:
                return;
            case ConnectorUpdateStatus.Checking:
                this.#running = true;
                this.#show(status);
                return;
            case ConnectorUpdateStatus.Waiting:
                this.#running = true;
                this.#waiting = true;
                if (this.#shown) {
                    this.install();
                } else {
                    this.#options.waiting(true);
                }
                return;
            case ConnectorUpdateStatus.Installing:
                this.#shown = true;
                this.#settle();
                this.#show(status);
                return;
            case ConnectorUpdateStatus.Current:
            case ConnectorUpdateStatus.Failed:
                this.#settle();
                this.#show(status);
                this.#running = false;
                this.#shown = false;
                if (this.#released) {
                    this.#released = false;
                    this.#options.resume();
                }
                return;
        }
    }

    #closed(): void {
        if (this.#link?.bound === true) {
            this.#options.closed();
        } else if (this.#running) {
            this.#receive(ConnectorUpdateStatus.Failed);
        }
    }

    /** The update no longer waits. */
    #settle(): void {
        if (this.#waiting) {
            this.#waiting = false;
            this.#options.waiting(false);
        }
    }

    #show(status: ConnectorUpdateStatus): void {
        if (this.#shown) {
            this.#options.report(ConnectorUpdateMessage.rows(status));
        }
    }
}
