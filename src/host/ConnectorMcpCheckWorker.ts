// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { on } from 'node:events';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import { ConnectorMcpCheckNetwork } from './ConnectorMcpCheckNetwork.ts';
import {
    HostMcpProtocol,
    type HostJsonObject,
    type HostMcpDiagnosticPeer,
} from './HostMcpProtocol.ts';

/** A private diagnostic session ends when its owning terminal cancels or exits. */
export class ConnectorMcpCheckWorker {
    public static async run(): Promise<void> {
        if (!process.connected) {
            throw new Error('MCP network diagnostics require private IPC.');
        }
        const disconnected: AbortController = new AbortController();
        process.once('disconnect', (): void => disconnected.abort());
        process.once('error', (): void => disconnected.abort());
        const signal: AbortSignal = AbortSignal.any([
            disconnected.signal,
            AbortSignal.timeout(11000),
        ]);
        const requests: NodeJS.AsyncIterator<unknown[]> = on(process, 'message', { signal });
        try {
            const initial: IteratorResult<unknown[]> = await requests.next();
            if (initial.done === true) {
                return;
            }
            const options: Readonly<Record<string, unknown>> = Boundary.record(initial.value[0], [
                'server',
            ]);
            const server: HostJsonObject = this.#object(options['server']);
            const url: unknown = server['url'];
            if (typeof url !== 'string') {
                throw new Error('MCP server URL required.');
            }
            await using peer: HostMcpDiagnosticPeer = await ConnectorMcpCheckNetwork.connect(
                url,
                server,
                signal,
            );
            process.send?.({ ok: true });
            for await (const [raw] of requests) {
                const value: Readonly<Record<string, unknown>> = Boundary.record(raw, [
                    'message',
                    'version',
                ]);
                const version: string | undefined =
                    typeof value['version'] === 'string' ? value['version'] : undefined;
                const result: unknown = await peer.send(
                    this.#object(value['message']),
                    signal,
                    version,
                );
                process.send?.({ ok: true, result });
            }
        } catch {
            if (process.connected) {
                process.send?.({ ok: false });
            }
        } finally {
            await requests.return?.();
            if (process.connected) {
                process.disconnect?.();
            }
        }
    }

    static #object(raw: unknown): HostJsonObject {
        return HostMcpProtocol.request({ jsonrpc: '2.0', method: 'mcp/check', params: raw }).params;
    }
}
