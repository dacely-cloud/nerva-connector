// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { HostMcpInputReference } from '../host/HostMcpInputReference.js';
import { join } from 'node:path';
import { visit } from 'jsonc-parser';
import { parse as parseToml, type TomlTable } from 'smol-toml';
import {
    McpConfigInput,
    McpConfigLimits,
    type McpConfigServer,
} from 'nerva-connector-protocol/protocol/McpConfigInput.js';
import { HostMcpInputStore, type HostMcpInputRecord } from '../host/HostMcpInputStore.js';
import { ConnectorMcpInputPlan } from './ConnectorMcpInputPlan.js';
import { ConnectorMcpOAuthCatalog, type ConnectorMcpEntries } from './ConnectorMcpOAuthCatalog.js';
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
export type { ConnectorMcpEntries } from './ConnectorMcpOAuthCatalog.js';

export interface ConnectorMcpImport {
    readonly entries: ConnectorMcpEntries;
    readonly inputPlan: ConnectorMcpInputPlan | null;
}

interface McpJsoncRange {
    readonly offset: number;
    readonly length: number;
}

/** Own the bounded MCP configuration file in the signed default workspace of this computer. */
export class ConnectorMcpCatalog {
    static readonly #folder: string = '.nerva-connector';
    static readonly #file: string = 'mcp.json';

    private constructor(public readonly directory: string) {}

    /**
     * The catalog of one signed host workspace, for reading only.
     *
     * @param directory - The default task directory of the current signed local approval
     */
    public static at(directory: string): ConnectorMcpCatalog {
        return new ConnectorMcpCatalog(directory);
    }

    /** Use the current signed local grant's default workspace, independently of the selected chat folder. */
    public static async open(configurationFile: string): Promise<ConnectorMcpCatalog> {
        const identity: ConnectorClientIdentity =
            await ConnectorClientConfiguration.load(configurationFile);
        using resources: DisposableStack = new DisposableStack();
        resources.use(identity.key);
        const grant: ConnectorHostLocalGrant | null = await ConnectorHostGrant.read(identity);
        if (
            grant?.profile.enabled !== true ||
            grant.folders !== undefined ||
            !grant.journalInitialized
        ) {
            throw new Error('Enable Full computer access in /settings to manage MCP servers.');
        }
        return new ConnectorMcpCatalog(grant.profile.directory);
    }

    /** A bare URL creates one entry. A standard JSON config preserves the supplied names and options. */
    public static parse(input: string): ConnectorMcpEntries {
        const prepared: ConnectorMcpImport = this.prepare(input);
        if ((prepared.inputPlan?.prompts.length ?? 0) !== 0) {
            throw new Error('Provide these inputs in the Connector MCP setup wizard');
        }
        return prepared.entries;
    }

    public static prepare(input: string, workspace?: string): ConnectorMcpImport {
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
            return { entries: { [name || 'mcp-server']: { url: url.href } }, inputPlan: null };
        }
        const inputPlan: ConnectorMcpInputPlan = ConnectorMcpInputPlan.prepare(
            this.#configuration(text),
            workspace,
        );
        const entries: ConnectorMcpEntries = Object.fromEntries(
            Object.entries(inputPlan.entries).map(
                ([id, server]: [string, McpConfigServer]): readonly [string, HostJsonObject] => [
                    id,
                    this.#json(server),
                ],
            ),
        );
        return { entries, inputPlan };
    }

    /** Older saved entries can still be edited even if their options cannot be used by Nexa. */
    public static forCheck(server: HostJsonObject): HostJsonObject {
        const config: McpConfigServer = McpConfigInput.server(server);
        if ('envFile' in config) {
            throw new Error(HostMcpInputReference.environmentFileImport);
        }
        return this.#json(
            'url' in config && config.oauth !== undefined ? { ...config, oauth: true } : config,
        );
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
            try {
                const parsed: TomlTable = parseToml(text, {
                    integersAsBigInt: 'asNeeded',
                });
                if (Object.hasOwn(parsed, 'mcp_servers')) {
                    return HostMcpProtocol.request(
                        {
                            jsonrpc: '2.0',
                            method: 'configuration',
                            params: { mcp_servers: parsed['mcp_servers'] },
                        },
                        true,
                    ).params;
                }
            } catch {
                // The user can correct malformed TOML without printing the pasted input.
            }
            throw new Error('Paste an MCP URL, JSON configuration, or Codex MCP TOML tables.');
        }
    }

    /** Read saved configuration without creating files or starting a server. */
    public async list(): Promise<ConnectorMcpEntries> {
        const folder: string = join(this.directory, ConnectorMcpCatalog.#folder);
        const path: string = join(folder, ConnectorMcpCatalog.#file);
        if (!(await ProtectedFiles.exists(path))) {
            return {};
        }
        const catalog: ConnectorMcpEntries = ConnectorMcpCatalog.#decode(
            await ProtectedFiles.readPrivate(path, McpConfigLimits.Bytes),
        );
        const options: string = join(folder, ConnectorMcpOAuthCatalog.file);
        return ConnectorMcpOAuthCatalog.restore(
            catalog,
            (await ProtectedFiles.exists(options))
                ? await ProtectedFiles.readPrivate(options, ConnectorMcpOAuthCatalog.bytes)
                : null,
        );
    }

    /** Publish an edited catalog under the native private directory lock without replacing a newer edit. */
    public async save(
        expected: ConnectorMcpEntries,
        catalog: ConnectorMcpEntries,
        signal: AbortSignal,
        inputs?: HostMcpInputRecord,
    ): Promise<void> {
        const file: string = ConnectorMcpCatalog.#file;
        const maximum: number = McpConfigLimits.Bytes;
        const path: string = join(this.directory, ConnectorMcpCatalog.#folder);
        const projection: ReturnType<typeof ConnectorMcpOAuthCatalog.project> =
            ConnectorMcpOAuthCatalog.project(catalog);
        const bytes: Buffer = Buffer.from(JSON.stringify({ mcpServers: projection.entries }));
        if (Object.keys(catalog).length > McpConfigLimits.Servers || bytes.length > maximum) {
            throw new Error(
                `MCP catalogs can contain up to ${McpConfigLimits.Servers} servers totaling 64 KiB.`,
            );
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
        const hasOptions: boolean = await owner.exists(ConnectorMcpOAuthCatalog.file);
        const existingOptions: Buffer | null = hasOptions
            ? await owner.read(ConnectorMcpOAuthCatalog.file, ConnectorMcpOAuthCatalog.bytes)
            : null;
        const editable: ConnectorMcpEntries = ConnectorMcpOAuthCatalog.restore(
            previous,
            existingOptions,
        );
        if (JSON.stringify(editable) !== JSON.stringify(expected)) {
            throw new Error('MCP servers changed in another window. Reopen /mcp and try again.');
        }
        const previousTickets: ReadonlySet<string> = ConnectorMcpCatalog.#tickets(editable);
        const currentTickets: ReadonlySet<string> = ConnectorMcpCatalog.#tickets(catalog);
        await owner.cleanPartial(file, maximum);
        if (inputs !== undefined) {
            if (!currentTickets.has(inputs.ticket) || previousTickets.has(inputs.ticket)) {
                throw new Error('Saved MCP inputs must belong to the new configuration');
            }
            signal.throwIfAborted();
            await HostMcpInputStore.write(inputs);
        }
        try {
            signal.throwIfAborted();
            const options: Buffer = ConnectorMcpOAuthCatalog.encode(previous, editable, projection);
            if (
                existingOptions === null ? options.byteLength > 2 : !existingOptions.equals(options)
            ) {
                await owner.cleanPartial(
                    ConnectorMcpOAuthCatalog.file,
                    ConnectorMcpOAuthCatalog.bytes,
                );
                await owner.write(
                    ConnectorMcpOAuthCatalog.file,
                    options,
                    ConnectorMcpOAuthCatalog.bytes,
                    !hasOptions,
                );
            }
            if (!exists || JSON.stringify(previous) !== JSON.stringify(projection.entries)) {
                await owner.write(file, bytes, maximum, !exists);
            }
        } catch (error: unknown) {
            if (inputs !== undefined) {
                await HostMcpInputStore.remove(inputs.ticket).catch((): void => undefined);
            }
            throw error;
        }
        for (const ticket of previousTickets) {
            if (!currentTickets.has(ticket)) {
                // A removal is already committed even if the local secret directory becomes unavailable.
                await HostMcpInputStore.remove(ticket).catch((): void => undefined);
            }
        }
    }

    static #tickets(catalog: ConnectorMcpEntries): ReadonlySet<string> {
        const tickets: Set<string> = new Set();
        for (const name of HostMcpInputReference.references(JSON.stringify(catalog))) {
            const ticket: string | null = HostMcpInputReference.ticket(name);
            if (ticket !== null) {
                tickets.add(ticket);
            }
        }
        return tickets;
    }

    static #decode(bytes: Buffer): ConnectorMcpEntries {
        // Older desktop builds persisted declarations before validating their connection options.
        // Preserve access to this file so the user can replace or remove such entries.
        const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const root: HostJsonObject = this.#json(raw);
        const catalog: HostJsonObject = this.#object(root['mcpServers'] ?? root['servers']);
        const keys: readonly string[] = Object.keys(catalog);
        if (keys.length > McpConfigLimits.Servers) {
            throw new Error(`MCP catalogs can contain up to ${McpConfigLimits.Servers} servers.`);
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
