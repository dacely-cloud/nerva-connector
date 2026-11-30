// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { join } from 'node:path';
import { visit } from 'jsonc-parser';
import {
    McpConfigInput,
    McpConfigLimits,
    type McpConfigServer,
} from 'nerva-connector-protocol/protocol/McpConfigInput.js';
import { ProtectedFiles } from '../local/ProtectedFiles.js';
import { WindowsStateOwner } from '../windows/WindowsStateOwner.js';
import { WindowsStateOperation } from '../windows/WindowsStateProtocol.js';
import {
    HostMcpProtocol,
    type HostJsonObject,
    type HostJsonValue,
} from '../host/HostMcpProtocol.js';
import {
    ConnectorClientConfiguration,
    type ConnectorClientIdentity,
} from './ConnectorClientConfiguration.js';
import { ConnectorHostGrant } from './ConnectorHostGrant.js';
import type { ConnectorHostLocalGrant } from './ConnectorHostGrantTypes.js';
import {
    ConnectorDirectoryPurpose,
    ConnectorPrivateDirectory,
} from './ConnectorPrivateDirectory.js';

/** Raw server entries use the same configuration envelope as Nexa's private MCP importer. */
export type ConnectorMcpEntries = Readonly<Record<string, HostJsonObject>>;

interface McpJsoncRange {
    readonly offset: number;
    readonly length: number;
}

/** Own the bounded MCP configuration file in the signed default workspace of this computer. */
export class ConnectorMcpCatalog {
    static readonly #folder: string = '.nerva-connector';
    static readonly #file: string = 'mcp.json';

    private constructor(public readonly directory: string) {}

    /** Use the current signed local grant's default workspace, independently of the selected chat folder. */
    public static async open(configurationFile: string): Promise<ConnectorMcpCatalog> {
        const identity: ConnectorClientIdentity =
            await ConnectorClientConfiguration.load(configurationFile);
        using resources: DisposableStack = new DisposableStack();
        resources.use(identity.key);
        const grant: ConnectorHostLocalGrant | null = await ConnectorHostGrant.read(identity);
        if (grant?.profile.enabled !== true || !grant.journalInitialized) {
            throw new Error('Enable Full computer access in /settings to manage MCP servers.');
        }
        return new ConnectorMcpCatalog(grant.profile.directory);
    }

    /** A bare URL creates one entry. A standard JSON config preserves the supplied names and options. */
    public static parse(input: string): ConnectorMcpEntries {
        const text: string = input.trim();
        if (!text.isWellFormed() || Buffer.byteLength(text) > McpConfigLimits.Bytes) {
            throw new Error('MCP configuration exceeds 64 KiB.');
        }
        if (URL.parse(text) !== null) {
            const url: URL = McpConfigInput.url(text);
            const name: string = (url.hostname + (url.port === '' ? '' : '-' + url.port))
                .replace(/[^A-Za-z0-9_-]+/gu, '-')
                .replace(/^-+/u, '')
                .slice(0, 64);
            return { [name || 'mcp-server']: { url: url.href } };
        }
        const raw: unknown = this.#configuration(text);
        return Object.fromEntries(
            Object.entries(McpConfigInput.read(raw)).map(
                ([id, server]: [string, McpConfigServer]): readonly [string, HostJsonObject] => [
                    id,
                    this.#json(server),
                ],
            ),
        );
    }

    /** Older saved entries can still be edited even if their options cannot be used by Nexa. */
    public static forCheck(server: HostJsonObject): HostJsonObject {
        return this.#json(McpConfigInput.server(server));
    }

    /** Keep JSON.parse's own-data semantics for keys such as __proto__ and preserve all literal tokens. */
    static #configuration(text: string): unknown {
        const removed: McpJsoncRange[] = [];
        let comma: McpJsoncRange | null = null;
        const startValue: () => void = (): void => {
            comma = null;
        };
        const endValue: () => void = (): void => {
            if (comma !== null) {
                removed.push(comma);
                comma = null;
            }
        };
        try {
            visit(
                text,
                {
                    onObjectBegin: startValue,
                    onArrayBegin: startValue,
                    onObjectProperty: startValue,
                    onLiteralValue: startValue,
                    onObjectEnd: endValue,
                    onArrayEnd: endValue,
                    onSeparator: (separator: string, offset: number, length: number): void => {
                        comma = separator === ',' ? { offset, length } : null;
                    },
                    onComment: (offset: number, length: number): void => {
                        removed.push({ offset, length });
                    },
                    onError: (): never => {
                        throw new Error('Malformed configuration');
                    },
                },
                { allowTrailingComma: true },
            );
            removed.sort(
                (left: McpJsoncRange, right: McpJsoncRange): number => left.offset - right.offset,
            );
            const parts: string[] = [];
            let cursor: number = 0;
            for (const range of removed) {
                parts.push(text.slice(cursor, range.offset));
                cursor = range.offset + range.length;
            }
            parts.push(text.slice(cursor));
            return JSON.parse(parts.join(' '));
        } catch {
            throw new Error('Paste a valid MCP URL or a JSON configuration.');
        }
    }

    /** Read saved configuration without creating files or starting a server. */
    public async list(): Promise<ConnectorMcpEntries> {
        const path: string = join(
            this.directory,
            ConnectorMcpCatalog.#folder,
            ConnectorMcpCatalog.#file,
        );
        return (await ProtectedFiles.exists(path))
            ? ConnectorMcpCatalog.#decode(
                  await ProtectedFiles.readPrivate(path, McpConfigLimits.Bytes),
              )
            : {};
    }

    /** Publish an edited catalog under the native private directory lock without replacing a newer edit. */
    public async save(
        expected: ConnectorMcpEntries,
        catalog: ConnectorMcpEntries,
        signal: AbortSignal,
    ): Promise<void> {
        const file: string = ConnectorMcpCatalog.#file;
        const maximum: number = McpConfigLimits.Bytes;
        const path: string = join(this.directory, ConnectorMcpCatalog.#folder);
        const bytes: Buffer = Buffer.from(JSON.stringify({ mcpServers: catalog }));
        if (Object.keys(catalog).length > McpConfigLimits.Servers || bytes.length > maximum) {
            throw new Error('This computer can store up to four MCP servers totaling 64 KiB.');
        }
        signal.throwIfAborted();
        if (process.platform === 'win32') {
            await WindowsStateOwner.request(WindowsStateOperation.McpCatalogDirectory, { path });
        } else {
            await ProtectedFiles.createDirectory(path);
        }
        await using owner: ConnectorPrivateDirectory = await ConnectorPrivateDirectory.open(
            path,
            ConnectorDirectoryPurpose.Installation,
        );
        const exists: boolean = await owner.exists(file);
        const previous: ConnectorMcpEntries = exists
            ? ConnectorMcpCatalog.#decode(await owner.read(file, maximum))
            : {};
        if (JSON.stringify(previous) !== JSON.stringify(expected)) {
            throw new Error('MCP servers changed in another window. Reopen /mcp and try again.');
        }
        await owner.cleanPartial(file, maximum);
        signal.throwIfAborted();
        await owner.write(file, bytes, maximum, !exists);
    }

    static #decode(bytes: Buffer): ConnectorMcpEntries {
        // Older desktop builds persisted declarations before validating their connection options.
        // Preserve access to this file so the user can replace or remove such entries.
        const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const root: HostJsonObject = this.#json(raw);
        const catalog: HostJsonObject = this.#object(root['mcpServers'] ?? root['servers']);
        const keys: readonly string[] = Object.keys(catalog);
        if (keys.length > McpConfigLimits.Servers) {
            throw new Error('This computer can store up to four MCP servers.');
        }
        return Object.fromEntries(
            keys.map((key: string): readonly [string, HostJsonObject] => [
                McpConfigInput.serverId(key),
                this.#object(catalog[key]),
            ]),
        );
    }

    static #json(value: unknown): HostJsonObject {
        return HostMcpProtocol.request({ jsonrpc: '2.0', method: 'configuration', params: value })
            .params;
    }

    static #object(value: HostJsonValue | undefined): HostJsonObject {
        if (
            value === undefined ||
            value === null ||
            typeof value !== 'object' ||
            Array.isArray(value)
        ) {
            throw new Error('Paste an MCP URL or JSON with an mcpServers object.');
        }
        return value as HostJsonObject;
    }
}
