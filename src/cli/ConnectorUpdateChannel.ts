// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    ConnectorUpdateMessage,
    ConnectorUpdateStatus,
    type ConnectorUpdatePacket,
} from '../update/ConnectorUpdateMessage.js';
import { ConnectorUpdateRequests } from '../update/ConnectorUpdateRequests.js';
import { WindowsBackgroundUpdate } from '../windows/WindowsBackgroundUpdate.js';

/** The console asks its installed supervisor to check without ever handling release keys, downloads or program writes. */
export class ConnectorUpdateChannel implements Disposable {
    readonly #windows: WindowsBackgroundUpdate | null = WindowsBackgroundUpdate.find();
    readonly #stop: AbortController = new AbortController();
    /** What the Nerva server may ask of this channel; such a check stays silent unless it installs. */
    public readonly requests: ConnectorUpdateRequests;
    /** A check runs, whoever asked for it. */
    #running: boolean = false;
    /** Only the server asked for the running check. */
    #quiet: boolean = false;
    readonly #report: (rows: readonly string[]) => void;
    readonly #closed: () => void;
    readonly #disconnect: () => void = (): void => this.#closed();
    readonly #receive: (message: unknown) => void = (message: unknown): void => {
        const status: ConnectorUpdateStatus | null = ConnectorUpdateMessage.read(message);
        if (status !== null && status !== ConnectorUpdateStatus.Check) {
            this.#running = true;
            this.#show(status, ConnectorUpdateMessage.rows(status));
        }
    };

    /**
     * The caller owns drawing; message text comes exclusively from the fixed update-status catalog.
     *
     * @param report - Draws the rows of a status
     * @param closed - Runs when the supervisor is gone
     * @param now - A monotonic clock in milliseconds for the server's requests
     */
    public constructor(
        report: (rows: readonly string[]) => void,
        closed: () => void,
        now?: () => number,
    ) {
        this.#report = report;
        this.#closed = closed;
        this.requests = new ConnectorUpdateRequests((): void => {
            if (this.available && !this.#running && !this.#stop.signal.aborted) {
                this.#quiet = true;
                this.#start(this.#stop.signal);
            }
        }, now);
        if (typeof process.send === 'function' && process.connected) {
            process.on('message', this.#receive);
            process.once('disconnect', this.#disconnect);
        }
    }

    /** Installed POSIX launchers provide private Node IPC; the Windows launcher provides a bounded native event. */
    public get available(): boolean {
        return this.#windows !== null || (typeof process.send === 'function' && process.connected);
    }

    /** Coalesced checks remain in the supervisor, independent of this console's connection and local approvals. */
    public check(signal: AbortSignal): void {
        signal.throwIfAborted();
        if (!this.available) {
            throw new Error('Automatic updates require the installed connector launcher');
        }
        this.#quiet = false;
        this.#show(
            ConnectorUpdateStatus.Checking,
            ConnectorUpdateMessage.rows(ConnectorUpdateStatus.Checking),
        );
        this.#start(signal);
    }

    #start(signal: AbortSignal): void {
        if (this.#windows !== null) {
            if (!this.#running) {
                this.#running = true;
                void this.#checkWindows(
                    this.#windows,
                    AbortSignal.any([this.#stop.signal, signal]),
                );
            }
            return;
        }
        const packet: ConnectorUpdatePacket = { nervaConnectorUpdate: ConnectorUpdateStatus.Check };
        this.#running = true;
        process.send?.(packet, (failure: Error | null): void => {
            if (failure !== null) {
                this.#show(
                    ConnectorUpdateStatus.Failed,
                    ConnectorUpdateMessage.rows(ConnectorUpdateStatus.Failed),
                );
            }
        });
    }

    /** Reports a status the person should see; an installation is always shown, with everything after it. */
    #show(status: ConnectorUpdateStatus, rows: readonly string[]): void {
        if (status === ConnectorUpdateStatus.Installing) {
            this.#quiet = false;
        }
        if (!this.#quiet) {
            this.#report(rows);
        }
        if (status === ConnectorUpdateStatus.Current || status === ConnectorUpdateStatus.Failed) {
            this.#running = false;
            this.#quiet = false;
        }
    }

    async #checkWindows(windows: WindowsBackgroundUpdate, signal: AbortSignal): Promise<void> {
        try {
            const status: ConnectorUpdateStatus = await windows.check(signal);
            if (!signal.aborted) {
                this.#show(
                    status,
                    status === ConnectorUpdateStatus.Failed
                        ? ["Couldn't check or download an update. See supervisor.log for details."]
                        : ConnectorUpdateMessage.rows(status),
                );
            }
        } catch {
            if (!signal.aborted) {
                this.#show(ConnectorUpdateStatus.Failed, [
                    "Couldn't reach the Windows updater. Reopen Nerva Connector and try /update again.",
                ]);
            }
        } finally {
            this.#running = false;
        }
    }

    /** Teardown detaches only this console's listener and lets normal shutdown release the IPC channel. */
    public [Symbol.dispose](): void {
        this.#stop.abort();
        process.removeListener('message', this.#receive);
        process.removeListener('disconnect', this.#disconnect);
    }
}
