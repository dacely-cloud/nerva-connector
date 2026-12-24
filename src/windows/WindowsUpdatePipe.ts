// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { existsSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import type {
    ConnectorUpdateLink,
    ConnectorUpdateLinkObserver,
} from '../update/ConnectorUpdateLink.js';
import {
    ConnectorUpdateMessage,
    type ConnectorUpdatePacket,
    type ConnectorUpdateStatus,
} from '../update/ConnectorUpdateMessage.js';
import { WindowsBackgroundStartup } from './WindowsBackgroundStartup.js';

/**
 * The installed Windows supervisor speaks over one named pipe with the messages the Mac and Linux supervisor uses.
 *
 * @remarks
 * The supervisor creates the pipe for the current user only and accepts only the process it started. It keeps the
 * authority over releases; a message carries one word.
 */
export class WindowsUpdatePipe implements ConnectorUpdateLink {
    /** Longest line either side sends. */
    public static readonly lineLimit: number = 256;
    /** The console keeps running when the supervisor ends. */
    public readonly bound: boolean = false;
    readonly #socket: Socket;
    #received: string = '';
    #open: boolean = true;

    /**
     * @param path - The pipe of the supervisor that started this process
     * @param observer - Learns of messages and of the end
     */
    public constructor(path: string, observer: ConnectorUpdateLinkObserver) {
        this.#socket = connect(path);
        this.#socket.setEncoding('latin1');
        this.#socket.on('data', (text: string): void => this.#read(text, observer));
        this.#socket.on('error', (): void => {
            this.#open = false;
        });
        this.#socket.once('close', (): void => {
            this.#open = false;
            observer.closed();
        });
    }

    /** The pipe the installed supervisor named for this process, or `null` without one. */
    public static find(
        platform: NodeJS.Platform = process.platform,
        environment: NodeJS.ProcessEnv = process.env,
        exists: (path: string) => boolean = existsSync,
    ): string | null {
        const token: string | undefined = environment['NERVA_CONNECTOR_UPDATE_PIPE'];
        return token !== undefined &&
            /^[a-f0-9]{32}$/u.test(token) &&
            WindowsBackgroundStartup.find(platform, environment, exists) !== null
            ? '\\\\.\\pipe\\nerva-connector-update-' + token
            : null;
    }

    /** Whether the supervisor holds its end; messages sent while connecting are kept. */
    public get open(): boolean {
        return this.#open;
    }

    /** Sends one message as a line. */
    public send(status: ConnectorUpdateStatus, failed: () => void): void {
        const packet: ConnectorUpdatePacket = { nervaConnectorUpdate: status };
        this.#socket.write(
            JSON.stringify(packet) + '\n',
            (failure: Error | null | undefined): void => {
                if (failure !== null && failure !== undefined) {
                    failed();
                }
            },
        );
    }

    /** Closes this console's end. */
    public [Symbol.dispose](): void {
        this.#open = false;
        this.#socket.removeAllListeners('close');
        this.#socket.destroy();
    }

    #read(text: string, observer: ConnectorUpdateLinkObserver): void {
        const lines: string[] = (this.#received + text).split('\n');
        this.#received = lines.pop() ?? '';
        if (this.#received.length > WindowsUpdatePipe.lineLimit) {
            this.#socket.destroy();
            return;
        }
        for (const line of lines) {
            let message: unknown;
            try {
                message = JSON.parse(line);
            } catch {
                /* A line that is no message ends the channel, as an oversized one does. */
                this.#socket.destroy();
                return;
            }
            const status: ConnectorUpdateStatus | null = ConnectorUpdateMessage.read(message);
            if (status !== null) {
                observer.received(status);
            }
        }
    }
}
