// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { HostJsonObject } from '../host/HostMcpProtocol.js';
import { ConnectorMcpCheck } from '../host/ConnectorMcpCheck.js';
import { createHmac, randomBytes } from 'node:crypto';
import {
    McpConfigInput,
    McpConfigLimits,
} from 'nerva-connector-protocol/protocol/McpConfigInput.js';
import {
    McpServerSummaries,
    type McpServerSummary,
} from 'nerva-connector-protocol/system/McpServerSummary.js';
import {
    ConnectorMcpCatalog,
    type ConnectorMcpEntries,
    type ConnectorMcpImport,
} from '../runtime/ConnectorMcpCatalog.js';
import {
    McpFailure,
    McpOperation,
    type DesktopMcp,
    type DesktopMcpResult,
    type DesktopMcpServer,
} from './ConnectorDesktopProtocol.js';

/** Bind edits to the catalog the local user saw. The revision reveals no reusable digest of saved values. */
export class ConnectorDesktopMcp {
    readonly #key: Buffer = randomBytes(32);

    public async apply(
        store: ConnectorMcpCatalog,
        request: DesktopMcp,
        signal: AbortSignal,
    ): Promise<DesktopMcpResult> {
        const current: ConnectorMcpEntries = await store.list();
        if (request.operation === McpOperation.List) {
            return this.#result(request, current);
        }
        if (request.revision !== this.#revision(request, current)) {
            return this.#result(request, current, McpFailure.Changed);
        }
        if (request.operation === McpOperation.Check) {
            const result: DesktopMcpResult = this.#result(request, current);
            const server: HostJsonObject | undefined = Object.hasOwn(current, request.value)
                ? current[request.value]
                : undefined;
            if (
                !server ||
                !result.servers.some(
                    (entry: DesktopMcpServer): boolean =>
                        entry.name === request.value && entry.enabled,
                )
            ) {
                return { ...result, error: McpFailure.Changed };
            }
            // Only an explicit local check may start a configured program. Never send output or credentials to the UI.
            let tools: number | null = null;
            try {
                tools = (
                    await ConnectorMcpCheck.run(
                        store.directory,
                        server,
                        AbortSignal.any([signal, AbortSignal.timeout(30000)]),
                    )
                ).tools;
            } catch {
                signal.throwIfAborted();
            }
            return { ...result, check: { name: request.value, tools } };
        }
        let next: ConnectorMcpEntries;
        let prepared: ConnectorMcpImport | undefined;
        if (request.operation === McpOperation.Remove) {
            if (!Object.hasOwn(current, request.value)) {
                return this.#result(request, current, McpFailure.Changed);
            }
            next = Object.fromEntries(
                Object.entries(current).filter(([name]): boolean => name !== request.value),
            );
        } else {
            try {
                prepared = ConnectorMcpCatalog.prepare(request.value, store.directory);
                if ((prepared.inputPlan?.prompts.length ?? 0) !== 0) {
                    return this.#result(request, current, McpFailure.Inputs);
                }
                for (const name of Object.keys(prepared.entries)) {
                    McpConfigInput.serverId(name);
                    if (Object.hasOwn(current, name)) {
                        return this.#result(request, current, McpFailure.Duplicate);
                    }
                }
            } catch {
                return this.#result(request, current, McpFailure.Invalid);
            }
            next = { ...current, ...prepared.entries };
            if (Object.keys(next).length > McpConfigLimits.Servers) {
                return this.#result(request, current, McpFailure.Limit);
            }
        }
        await store.save(
            current,
            next,
            signal,
            prepared?.inputPlan?.record(new Map<string, string>()),
        );
        return this.#result(request, await store.list());
    }

    #revision(request: DesktopMcp, entries: ConnectorMcpEntries): string {
        return createHmac('sha256', this.#key)
            .update(JSON.stringify([request.environmentId, request.folder, entries]))
            .digest('hex');
    }

    #result(
        request: DesktopMcp,
        entries: ConnectorMcpEntries,
        error: McpFailure | null = null,
    ): DesktopMcpResult {
        const servers: DesktopMcpServer[] = [];
        for (const name of Object.keys(entries).sort()) {
            try {
                const server: McpServerSummary | undefined = McpServerSummaries.of({
                    [name]: McpConfigInput.server(entries[name]),
                })[0];
                if (server) {
                    servers.push(server);
                }
            } catch {
                servers.push({ name, enabled: false, transport: null });
            }
        }
        return {
            requestId: request.requestId,
            revision: this.#revision(request, entries),
            servers,
            error,
        };
    }
}
