// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash } from 'node:crypto';
import { McpConfigLimits } from 'nerva-connector-protocol/protocol/McpConfigInput.js';
import {
    McpConfigOAuth,
    type McpConfigOAuthOptions,
} from 'nerva-connector-protocol/protocol/McpConfigOAuth.js';
import {
    HostMcpProtocol,
    type HostJsonObject,
    type HostJsonValue,
} from '../host/HostMcpProtocol.js';
/** Editable server entries share the host's JSON representation. */
export type ConnectorMcpEntries = Readonly<Record<string, HostJsonObject>>;

interface ConnectorMcpOAuthProjection {
    readonly entries: ConnectorMcpEntries;
    readonly options: Readonly<Record<string, McpConfigOAuthOptions>>;
}

/** Public client settings stay with the wizard. Nexa's catalog retains its existing OAuth flag. */
export class ConnectorMcpOAuthCatalog {
    public static readonly file = 'mcp-oauth.json';
    public static readonly bytes: number = 2 * McpConfigLimits.Bytes + 1024;

    public static project(catalog: ConnectorMcpEntries): ConnectorMcpOAuthProjection {
        const options: Map<string, McpConfigOAuthOptions> = new Map();
        const entries: ConnectorMcpEntries = Object.fromEntries(
            Object.entries(catalog).map(
                ([id, server]: [string, HostJsonObject]): readonly [string, HostJsonObject] => {
                    const raw: HostJsonValue | undefined = server['oauth'];
                    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
                        try {
                            options.set(id, McpConfigOAuth.read(raw));
                            return [id, { ...server, oauth: true }];
                        } catch {
                            // Keep unsupported entries from older catalogs editable.
                        }
                    }
                    return [id, server];
                },
            ),
        );
        return { entries, options: Object.fromEntries(options) };
    }

    public static restore(catalog: ConnectorMcpEntries, bytes: Buffer | null): ConnectorMcpEntries {
        if (bytes === null) {
            return catalog;
        }
        const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const snapshot: HostJsonObject = HostMcpProtocol.request({
            jsonrpc: '2.0',
            method: 'configuration',
            params: raw,
        }).params;
        const options: HostJsonValue | undefined = snapshot[this.#digest(catalog)];
        if (options === undefined) {
            return catalog;
        }
        if (options === null || typeof options !== 'object' || Array.isArray(options)) {
            throw new Error('Invalid saved MCP OAuth client settings');
        }
        return Object.fromEntries(
            Object.entries(catalog).map(
                ([id, server]: [string, HostJsonObject]): readonly [string, HostJsonObject] => {
                    const value: unknown = Object.hasOwn(options, id)
                        ? Reflect.get(options, id)
                        : undefined;
                    return server['oauth'] === true && value !== undefined
                        ? [id, { ...server, oauth: { ...McpConfigOAuth.read(value) } }]
                        : [id, server];
                },
            ),
        );
    }

    /** Retain the previous snapshot until the projected catalog has been atomically published. */
    public static encode(
        previous: ConnectorMcpEntries,
        previousEditable: ConnectorMcpEntries,
        next: ConnectorMcpOAuthProjection,
    ): Buffer {
        const versions: Map<string, Readonly<Record<string, McpConfigOAuthOptions>>> = new Map();
        const before: ConnectorMcpOAuthProjection = this.project(previousEditable);
        if (Object.keys(before.options).length !== 0) {
            versions.set(this.#digest(previous), before.options);
        }
        const digest: string = this.#digest(next.entries);
        if (Object.keys(next.options).length === 0) {
            versions.delete(digest);
        } else {
            versions.set(digest, next.options);
        }
        return Buffer.from(JSON.stringify(Object.fromEntries(versions)));
    }

    static #digest(catalog: ConnectorMcpEntries): string {
        return createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
    }
}
