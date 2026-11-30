// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { homedir } from 'node:os';
import { join } from 'node:path';
import { McpConfigLimits } from 'nerva-connector-protocol/protocol/McpConfigInput.js';
import { ExecutionMachineBoundary as Boundary } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';
import { HostMcpEnvironmentFile } from './HostMcpEnvironmentFile.ts';
import { HostMcpInputReference } from './HostMcpInputReference.ts';
import { ProtectedFiles } from '../local/ProtectedFiles.ts';
import {
    ConnectorDirectoryPurpose,
    ConnectorPrivateDirectory,
} from '../runtime/ConnectorPrivateDirectory.ts';
import { WindowsStateOwner } from '../windows/WindowsStateOwner.ts';
import {
    WindowsStateOperation,
    type WindowsStateResponse,
} from '../windows/WindowsStateProtocol.ts';

export interface HostMcpInputValue {
    readonly value: string;
    readonly targets: readonly string[];
    readonly environmentFile?: true;
}

export interface HostMcpInputRecord {
    readonly ticket: string;
    readonly inputs: Readonly<Record<string, HostMcpInputValue>>;
}

/** Keep answers in the native owner-private state directory. */
export class HostMcpInputStore {
    static readonly #bytes = 131072;

    public static async write(record: HostMcpInputRecord): Promise<void> {
        const root: string = await this.#root();
        const leaf: string = this.#leaf(record.ticket);
        const bytes: Buffer = Buffer.from(JSON.stringify(record.inputs), 'utf8');
        try {
            Boundary.count(bytes.length, 1, this.#bytes);
            await ProtectedFiles.createDirectory(root);
            await using owner: ConnectorPrivateDirectory = await ConnectorPrivateDirectory.open(
                root,
                ConnectorDirectoryPurpose.Runtime,
            );
            await owner.cleanPartial(leaf, this.#bytes);
            await owner.write(leaf, bytes, this.#bytes, true);
        } finally {
            bytes.fill(0);
        }
    }

    public static async remove(ticket: string): Promise<void> {
        const root: string = await this.#root();
        const leaf: string = this.#leaf(ticket);
        if (!(await ProtectedFiles.exists(join(root, leaf)))) {
            return;
        }
        await using owner: ConnectorPrivateDirectory = await ConnectorPrivateDirectory.open(
            root,
            ConnectorDirectoryPurpose.Runtime,
        );
        await owner.remove(leaf, this.#bytes);
    }

    /** Read each file once per request. Callers use the normal signed process authorization first. */
    public static async resolve(
        names: readonly string[],
        target: string,
        file?: string,
    ): Promise<ReadonlyMap<string, string>> {
        const files: Map<string, Readonly<Record<string, unknown>>> = new Map();
        const values: Map<string, string> = new Map();
        for (const name of names) {
            const ticket: string | null = HostMcpInputReference.ticket(name);
            if (ticket === null || values.has(name)) {
                continue;
            }
            let inputs: Readonly<Record<string, unknown>> | undefined = files.get(ticket);
            if (inputs === undefined) {
                const bytes: Buffer = await ProtectedFiles.readPrivate(
                    join(await this.#root(), this.#leaf(ticket)),
                    this.#bytes,
                );
                try {
                    const value: unknown = JSON.parse(
                        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
                    );
                    if (
                        value === null ||
                        typeof value !== 'object' ||
                        Array.isArray(value) ||
                        Object.keys(value).length > HostMcpInputReference.recordSlots
                    ) {
                        throw new Error('Invalid saved MCP input record');
                    }
                    inputs = Boundary.record(value, Object.keys(value));
                    files.set(ticket, inputs);
                } finally {
                    bytes.fill(0);
                }
            }
            const environmentFile: boolean = name === file;
            const entry: Readonly<Record<string, unknown>> = Boundary.record(
                inputs[name],
                environmentFile ? ['value', 'targets', 'environmentFile'] : ['value', 'targets'],
            );
            if (environmentFile && entry['environmentFile'] !== true) {
                throw new Error('Invalid saved MCP environment file reference');
            }
            if (!Boundary.array(entry['targets'], McpConfigLimits.Servers).includes(target)) {
                throw new Error('Saved MCP input belongs to a different server');
            }
            values.set(
                name,
                Boundary.text(
                    entry['value'],
                    environmentFile
                        ? HostMcpEnvironmentFile.maximumPathBytes
                        : HostMcpInputReference.valueBytes,
                ),
            );
        }
        return values;
    }

    static async #root(): Promise<string> {
        if (process.platform !== 'win32') {
            return join(homedir(), '.nerva-mcp-inputs');
        }
        const result: WindowsStateResponse = await WindowsStateOwner.request(
            WindowsStateOperation.Root,
        );
        if (result.path === null) {
            throw new Error('Cannot locate protected connector state');
        }
        return join(result.path, '.nerva-mcp-inputs');
    }

    static #leaf(ticket: string): string {
        if (!HostMcpInputReference.validTicket(ticket)) {
            throw new Error('Invalid MCP input ticket');
        }
        return ticket + '.json';
    }
}
