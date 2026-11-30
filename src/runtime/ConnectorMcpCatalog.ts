// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { join } from 'node:path';
import { ProtectedFiles } from '../local/ProtectedFiles.js';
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

/** Own the bounded MCP configuration file in the signed default workspace of this computer. */
export class ConnectorMcpCatalog {
    static readonly #folder: string = '.nerva-connector';
    static readonly #file: string = 'mcp.json';
    static readonly #bytes: number = 65536;
    static readonly #limit: number = 4;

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
        if (!text.isWellFormed() || Buffer.byteLength(text) > this.#bytes) {
            throw new Error('MCP configuration exceeds 64 KiB.');
        }
        if (text.startsWith('{')) {
            let raw: unknown;
            try {
                raw = JSON.parse(text);
            } catch {
                throw new Error('The pasted MCP configuration is not valid JSON.');
            }
            return this.#entries(raw);
        }
        const url: URL = this.#url(text);
        const name: string = (url.hostname + (url.port === '' ? '' : '-' + url.port))
            .replace(/[^A-Za-z0-9_-]+/gu, '-')
            .replace(/^-+/u, '')
            .slice(0, 64);
        return { [name || 'mcp-server']: { url: url.href } };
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
                  await ProtectedFiles.readPrivate(path, ConnectorMcpCatalog.#bytes),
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
        const maximum: number = ConnectorMcpCatalog.#bytes;
        const path: string = join(this.directory, ConnectorMcpCatalog.#folder);
        const bytes: Buffer = Buffer.from(JSON.stringify({ mcpServers: catalog }));
        if (Object.keys(catalog).length > ConnectorMcpCatalog.#limit || bytes.length > maximum) {
            throw new Error('This computer can store up to four MCP servers totaling 64 KiB.');
        }
        signal.throwIfAborted();
        await ProtectedFiles.createDirectory(path);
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
        return this.#entries(
            JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
            true,
        );
    }

    static #entries(raw: unknown, allowEmpty: boolean = false): ConnectorMcpEntries {
        const root: HostJsonObject = HostMcpProtocol.request({
            jsonrpc: '2.0',
            method: 'configuration',
            params: raw,
        }).params;
        const selected: HostJsonObject = this.#object(root['mcpServers'] ?? root['servers']);
        const entries: readonly [string, HostJsonObject][] = Object.entries(selected).map(
            ([name, rawServer]: [string, HostJsonValue]): [string, HostJsonObject] => {
                if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(name)) {
                    throw new Error(
                        'MCP server names must use up to 64 letters, numbers, hyphens or underscores.',
                    );
                }
                const server: HostJsonObject = this.#object(rawServer);
                if (typeof server['url'] === 'string' && server['command'] === undefined) {
                    this.#url(server['url']);
                } else if (
                    typeof server['command'] !== 'string' ||
                    server['command'].trim() === '' ||
                    server['url'] !== undefined ||
                    (server['args'] !== undefined &&
                        (!Array.isArray(server['args']) ||
                            server['args'].some(
                                (arg: unknown): boolean => typeof arg !== 'string',
                            )))
                ) {
                    throw new Error(`Add a URL or a command with an arguments array for ${name}.`);
                }
                return [name, server];
            },
        );
        if ((!allowEmpty && entries.length < 1) || entries.length > this.#limit) {
            throw new Error('Paste a JSON configuration with one to four MCP servers.');
        }
        return Object.fromEntries(entries);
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

    static #url(value: string): URL {
        const url: URL | null = URL.parse(value);
        if (
            url === null ||
            !['https:', 'http:', 'wss:', 'ws:'].includes(url.protocol) ||
            url.username ||
            url.password ||
            url.hash
        ) {
            throw new Error(
                'Enter an HTTP or WebSocket MCP URL without embedded credentials or a fragment.',
            );
        }
        return url;
    }
}
