// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash, randomBytes } from 'node:crypto';
import { normalize } from 'node:path';
import { ExecutionMachineBoundary as Boundary } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';
import { McpConfigLimits } from 'nerva-connector-protocol/protocol/McpConfigInput.js';
import type { McpStdioFields } from 'nerva-connector-protocol/protocol/McpStdioLaunch.js';

/** An opaque environment name refers to a device-owned value for an admitted MCP target. */
export class HostMcpInputReference {
    public static readonly slots = 16;
    public static readonly recordSlots: number = this.slots + McpConfigLimits.Servers;
    public static readonly environmentFileKey = 'NERVA_CONNECTOR_MCP_ENV_FILE';
    public static readonly environmentFileImport: string =
        'Import the MCP environment file through /mcp on this computer';
    public static readonly valueBytes = 4096;
    static readonly #prefix = 'NERVA_CONNECTOR_MCP_INPUT_';
    static readonly #template = '${env:' + HostMcpInputReference.#prefix;
    static readonly #ticketLength = 32;

    public static createTicket(): string {
        return randomBytes(this.#ticketLength / 2).toString('hex');
    }

    public static name(ticket: string, index: number): string {
        return (
            this.#prefix + ticket + '_' + Boundary.count(index, 0, this.recordSlots - 1).toString()
        );
    }

    public static reference(name: string): string {
        return '${env:' + name + '}';
    }

    public static fileName(value: string): string {
        const [name]: readonly string[] = this.references(value);
        if (name === undefined || value !== this.reference(name)) {
            throw new Error(this.environmentFileImport);
        }
        return name;
    }

    public static reserved(name: string): boolean {
        return name.startsWith(this.#prefix);
    }

    public static readonly environment: (name: string) => string | undefined = (
        name: string,
    ): string | undefined =>
        !this.reserved(name) && Object.hasOwn(process.env, name) ? process.env[name] : undefined;

    public static ticket(name: string): string | null {
        if (!this.reserved(name)) {
            return null;
        }
        const [ticket, index, extra]: readonly string[] = name
            .slice(this.#prefix.length)
            .split('_');
        const slot: number = Number(index);
        if (
            extra !== undefined ||
            !this.validTicket(ticket) ||
            !Number.isInteger(slot) ||
            slot < 0 ||
            slot >= this.recordSlots ||
            slot.toString() !== index
        ) {
            throw new Error('Invalid MCP input reference');
        }
        return ticket;
    }

    /** Scan only the emitted placeholder grammar. Literal environment values are never read here. */
    public static readonly references: (text: string | null) => readonly string[] = (
        text: string | null,
    ): readonly string[] => {
        if (text === null) {
            return [];
        }
        const names: Set<string> = new Set();
        let index: number = 0;
        for (;;) {
            const start: number = text.indexOf(this.#template, index);
            if (start === -1) {
                return [...names];
            }
            const end: number = text.indexOf('}', start + this.#template.length);
            if (end === -1) {
                throw new Error('Unclosed MCP input reference');
            }
            const name: string = text.slice(start + '${env:'.length, end);
            this.ticket(name);
            names.add(name);
            index = end + 1;
        }
    };

    /** Keep persisted input answers out of unsolicited launches and other network origins. */
    public static networkTarget(url: URL): string {
        return this.#digest(['network', url.origin]);
    }

    /** Bind to the original launch, before substitutions or device-specific path expansion. */
    public static stdioTarget(fields: McpStdioFields<string | null>, workspace: string): string {
        const variables: readonly (readonly [string, string | null])[] = Object.keys(fields.env)
            .sort()
            .map((name: string): readonly [string, string | null] => [
                name,
                fields.env[name] ?? null,
            ]);
        const directory: string =
            process.platform === 'win32'
                ? normalize(workspace).toLowerCase()
                : normalize(workspace);
        return this.#digest([
            'stdio',
            directory,
            fields.command,
            fields.args,
            variables,
            fields.cwd,
            ...(fields.inheritEnvironment === undefined ? [] : [fields.inheritEnvironment]),
        ]);
    }

    public static validTicket(ticket: string | undefined): ticket is string {
        return (
            ticket !== undefined &&
            ticket.length === this.#ticketLength &&
            Array.from(ticket).every((character: string): boolean =>
                '0123456789abcdef'.includes(character),
            )
        );
    }

    static #digest(
        value: readonly (
            string | null | readonly string[] | readonly (readonly [string, string | null])[]
        )[],
    ): string {
        return createHash('sha256').update(JSON.stringify(value)).digest('hex');
    }
}
