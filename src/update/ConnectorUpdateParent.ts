// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { ConnectorUpdateLink, ConnectorUpdateLinkObserver } from './ConnectorUpdateLink.js';
import {
    ConnectorUpdateMessage,
    type ConnectorUpdatePacket,
    type ConnectorUpdateStatus,
} from './ConnectorUpdateMessage.js';

/** The Mac and Linux supervisor is the parent process and speaks over private Node IPC. */
export class ConnectorUpdateParent implements ConnectorUpdateLink {
    /** The console ends together with the supervisor. */
    public readonly bound: boolean = true;
    readonly #receive: (message: unknown) => void;
    readonly #closed: () => void;

    private constructor(observer: ConnectorUpdateLinkObserver) {
        this.#receive = (message: unknown): void => {
            const status: ConnectorUpdateStatus | null = ConnectorUpdateMessage.read(message);
            if (status !== null) {
                observer.received(status);
            }
        };
        this.#closed = observer.closed;
        process.on('message', this.#receive);
        process.once('disconnect', this.#closed);
    }

    /** Opens the channel, or returns `null` when no supervisor started this process. */
    public static open(observer: ConnectorUpdateLinkObserver): ConnectorUpdateParent | null {
        return typeof process.send === 'function' && process.connected
            ? new ConnectorUpdateParent(observer)
            : null;
    }

    /** Whether the parent still holds its end. */
    public get open(): boolean {
        return process.connected;
    }

    /** Sends one message to the parent. */
    public send(status: ConnectorUpdateStatus, failed: () => void): void {
        const packet: ConnectorUpdatePacket = { nervaConnectorUpdate: status };
        process.send?.(packet, (failure: Error | null): void => {
            if (failure !== null) {
                failed();
            }
        });
    }

    /** Detaches only this console's listeners; normal shutdown releases the channel. */
    public [Symbol.dispose](): void {
        process.removeListener('message', this.#receive);
        process.removeListener('disconnect', this.#closed);
    }
}
