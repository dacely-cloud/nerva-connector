// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { on } from 'node:events';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import { McpConfigLimits } from 'nerva-connector-protocol/protocol/McpConfigInput.js';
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
        const stop: AbortController = new AbortController();
        process.once('disconnect', (): void => stop.abort());
        process.once('error', (): void => stop.abort());
        let limit: NodeJS.Timeout = setTimeout((): void => stop.abort(), 15000);
        const signal: AbortSignal = stop.signal;
        const requests: NodeJS.AsyncIterator<unknown[]> = on(process, 'message', { signal });
        try {
            const initial: IteratorResult<unknown[]> = await requests.next();
            if (initial.done === true) {
                return;
            }
            const options: Readonly<Record<string, unknown>> = Boundary.record(initial.value[0], [
                'server',
                'lifetimeMs',
            ]);
            const lifetimeMs: number = Boundary.count(
                options['lifetimeMs'],
                2 * McpConfigLimits.TimeoutMs,
            );
            if (lifetimeMs < 1) {
                throw new Error('MCP check lifetime required.');
            }
            clearTimeout(limit);
            limit = setTimeout((): void => stop.abort(), lifetimeMs + 1000);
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
        } catch (caught: unknown) {
            if (process.connected) {
                process.send?.({ ok: false, error: this.#reason(caught) });
            }
        } finally {
            clearTimeout(limit);
            await requests.return?.();
            if (process.connected) {
                process.disconnect?.();
            }
        }
    }

    /** One bounded line naming the failure and, for a socket error, its system code. */
    static #reason(caught: unknown): string {
        if (!(caught instanceof Error)) {
            return 'The MCP connection check failed.';
        }
        const cause: unknown = caught.cause;
        const code: unknown = cause instanceof Error ? Reflect.get(cause, 'code') : undefined;
        const text: string = (
            caught.message +
            (cause instanceof Error && cause.message !== '' && cause.message !== caught.message
                ? ': ' + cause.message
                : '') +
            (typeof code === 'string' && !caught.message.includes(code) ? ' (' + code + ')' : '')
        )
            .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
            .trim();
        return text === ''
            ? 'The MCP connection check failed.'
            : text.length > 300
              ? text.slice(0, 299) + '…'
              : text;
    }

    static #object(raw: unknown): HostJsonObject {
        return HostMcpProtocol.request({ jsonrpc: '2.0', method: 'mcp/check', params: raw }).params;
    }
}
