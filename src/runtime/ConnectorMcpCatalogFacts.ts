// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    McpConfigInput,
    type McpConfigServer,
} from 'nerva-connector-protocol/protocol/McpConfigInput.js';
import {
    McpServerSummaries,
    type McpServerSummary,
} from 'nerva-connector-protocol/system/McpServerSummary.js';
import { ConnectorMcpCatalog, type ConnectorMcpEntries } from './ConnectorMcpCatalog.js';

/** One saved stdio server's unresolved program and arguments, which name the standard error of a process started from it. */
export interface ConnectorMcpSavedLaunch {
    readonly name: string;
    readonly command: string;
    readonly args: readonly string[];
}

/** What the connector reports or uses about its saved `/mcp` catalog, read without starting any server. */
export interface ConnectorMcpCatalogView {
    /** Name, transport and enabled state of every saved server that still validates. */
    readonly summaries: readonly McpServerSummary[];
    /** Literal environment, header and sign-in option values, which diagnostics must never return. */
    readonly secrets: readonly string[];
    readonly launches: readonly ConnectorMcpSavedLaunch[];
}

/** Reads the facts of a saved MCP catalog that may leave this computer, and the values that must not. */
export class ConnectorMcpCatalogFacts {
    /** A catalog with no file yet reads as empty. */
    public static readonly empty: ConnectorMcpCatalogView = Object.freeze({
        summaries: Object.freeze([]),
        secrets: Object.freeze([]),
        launches: Object.freeze([]),
    });

    /**
     * Reads the catalog in one approved host workspace.
     *
     * @remarks
     * An entry an older build saved without validating it is left out of the summary, because its transport cannot
     * be named; `/mcp` still lists it so the person can repair or remove it. Its literal values are still collected
     * as secrets.
     *
     * @param directory - The default task directory of the current signed local approval
     */
    public static async read(directory: string): Promise<ConnectorMcpCatalogView> {
        const entries: ConnectorMcpEntries = await ConnectorMcpCatalog.at(directory).list();
        const valid: Record<string, McpConfigServer> = {};
        const secrets: Set<string> = new Set();
        const launches: ConnectorMcpSavedLaunch[] = [];
        for (const [name, raw] of Object.entries(entries)) {
            this.#collect(raw['env'], secrets);
            this.#collect(raw['headers'], secrets);
            this.#collect(raw['oauth'], secrets);
            let server: McpConfigServer;
            try {
                server = McpConfigInput.server(raw);
            } catch {
                /** An unvalidated legacy entry has no reportable transport; its values were collected above. */
                continue;
            }
            valid[name] = server;
            if ('command' in server) {
                launches.push({ name, command: server.command, args: server.args ?? [] });
            }
        }
        return {
            summaries: McpServerSummaries.of(valid),
            secrets: [...secrets],
            launches,
        };
    }

    static #collect(value: unknown, secrets: Set<string>): void {
        if (typeof value === 'string') {
            secrets.add(value);
            return;
        }
        if (value !== null && typeof value === 'object') {
            for (const entry of Object.values(value)) {
                this.#collect(entry, secrets);
            }
        }
    }
}
