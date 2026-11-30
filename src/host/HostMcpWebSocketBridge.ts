// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { type RawData } from 'ws';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import { ExecutionMachineBoundary as MachineBoundary } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';
import { HostMcpHeaderEnvironment } from './HostMcpHeaderEnvironment.ts';
import { HostMcpWireLines } from './HostMcpWireLines.ts';

/** One JSON-RPC object per text message across one device-owned WebSocket. */
export class HostMcpWebSocketBridge {
    public static async run(): Promise<void> {
        const frames: AsyncGenerator<string, void, undefined> = HostMcpWireLines.read(
            process.stdin,
        );
        let socket: WebSocket | null = null;
        let failure: boolean = false;
        try {
            const frame: IteratorResult<string, void> = await frames.next();
            if (frame.done) {
                return;
            }
            socket = await this.#connect(frame.value);
            const peer: WebSocket = socket;
            const closed: Promise<unknown[]> = once(peer, 'close');
            void closed.catch((): void => undefined);
            peer.on('error', (): void => {
                failure = true;
                process.stdin.destroy();
            });
            const disconnect: () => void = (): void => {
                process.stdin.destroy();
            };
            peer.once('close', disconnect);
            process.stdout.once('error', disconnect);
            peer.on('message', (payload: RawData, binary: boolean): void => {
                try {
                    this.#forward(peer, payload, binary);
                } catch {
                    failure = true;
                    peer.close(1003);
                    process.stdin.destroy();
                }
            });
            await once(peer, 'open');
            process.stderr.write('ready\n');
            for await (const line of frames) {
                const message: string = this.#message(line);
                await new Promise<void>(
                    (resolve: () => void, reject: (error: Error) => void): void => {
                        peer.send(message, (error?: Error | null): void => {
                            if (error == null) {
                                resolve();
                            } else {
                                reject(error);
                            }
                        });
                    },
                );
            }
            if (failure) {
                throw new Error('MCP WebSocket disconnected with an error');
            }
            peer.close(1000);
            await Promise.race([closed, delay(500, undefined, { ref: false })]);
        } catch {
            process.stderr.write('MCP WebSocket connection failed or closed.\n');
            process.exitCode = 70;
        } finally {
            socket?.terminate();
            process.stdin.destroy();
            await frames.return();
        }
    }

    static async #connect(line: string): Promise<WebSocket> {
        const raw: unknown = JSON.parse(line);
        const value: Readonly<Record<string, unknown>> = Boundary.record(raw, [
            'url',
            'headers',
            'headerEnvironment',
            'protocols',
            'timeoutMs',
        ]);
        const url: URL = new URL(MachineBoundary.text(value['url'], 16384));
        if (
            (url.protocol !== 'ws:' && url.protocol !== 'wss:') ||
            url.username !== '' ||
            url.password !== '' ||
            url.hash !== ''
        ) {
            throw new Error('Invalid MCP WebSocket endpoint');
        }
        const headers: Headers = new Headers();
        for (const pair of Boundary.array(value['headers'], 128)) {
            const entries: readonly unknown[] = Boundary.array(pair, 2);
            const name: string = MachineBoundary.text(entries[0], 256).toLowerCase();
            if (
                name.startsWith('sec-websocket-') ||
                ['host', 'connection', 'upgrade', 'content-length', 'transfer-encoding'].includes(
                    name,
                )
            ) {
                throw new Error('MCP WebSocket handshake headers are transport-controlled');
            }
            headers.append(name, MachineBoundary.text(entries[1], 16384));
        }
        await HostMcpHeaderEnvironment.apply(headers, value['headerEnvironment'], url);
        const protocols: string[] = Boundary.array(value['protocols'], 16).map(
            (entry: unknown): string => MachineBoundary.text(entry, 128),
        );
        return new WebSocket(url, protocols, {
            headers: Object.fromEntries(headers),
            handshakeTimeout: MachineBoundary.count(value['timeoutMs'], 1, 3600000),
            followRedirects: false,
            perMessageDeflate: false,
            maxPayload: HostMcpWireLines.maximum,
        });
    }

    static #message(line: string): string {
        const message: unknown = JSON.parse(line);
        if (
            message === null ||
            typeof message !== 'object' ||
            Array.isArray(message) ||
            !('jsonrpc' in message) ||
            message.jsonrpc !== '2.0'
        ) {
            throw new Error('Invalid MCP WebSocket JSON-RPC message');
        }
        // A validated JSON string literal has no raw CR or LF; only framing whitespace is changed.
        return line.replaceAll('\r', ' ').replaceAll('\n', ' ');
    }

    static #forward(socket: WebSocket, data: RawData, binary: boolean): void {
        if (binary || !Buffer.isBuffer(data)) {
            throw new Error('MCP WebSocket requires text messages');
        }
        if (process.stdout.writableLength > HostMcpWireLines.maximum) {
            throw new Error('MCP WebSocket output exceeded its byte limit');
        }
        const line: string = this.#message(data.toString('utf8'));
        if (!process.stdout.write(line + '\n') && !socket.isPaused) {
            socket.pause();
            process.stdout.once('drain', (): void => socket.resume());
        }
    }
}
