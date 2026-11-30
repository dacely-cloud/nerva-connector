// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ExecutionMachineBoundary as Boundary } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';

/** Expand only configured header templates inside the selected process environment. */
export class HostMcpHeaderEnvironment {
    public static apply(headers: Headers, raw: unknown): void {
        if (raw === undefined) {
            return;
        }
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error('Invalid MCP header environment');
        }
        const names: readonly string[] = Object.keys(raw);
        if (names.length > 128) {
            throw new Error('Too many MCP header templates');
        }
        for (const [name, parts] of Object.entries(Boundary.record(raw, names))) {
            if (
                !headers.has(name) ||
                name !== name.toLowerCase() ||
                name.startsWith('mcp-') ||
                [
                    'host',
                    'last-event-id',
                    'accept',
                    'content-type',
                    'content-length',
                    'origin',
                ].includes(name)
            ) {
                throw new Error(
                    'MCP header templates cannot override transport-controlled headers',
                );
            }
            let value: string = '';
            for (const part of Boundary.array(parts, 128)) {
                value = Boundary.text(value + this.#part(part), 16384);
            }
            headers.set(name, value);
        }
    }

    static #part(raw: unknown): string {
        if (typeof raw === 'string') {
            return Boundary.text(raw, 16384);
        }
        const keys: readonly string[] =
            raw !== null && typeof raw === 'object' && Object.hasOwn(raw, 'fallback')
                ? ['name', 'fallback']
                : ['name'];
        const entry: Readonly<Record<string, unknown>> = Boundary.record(raw, keys);
        const name: string = Boundary.text(entry['name'], 256);
        const fallback: string | undefined =
            entry['fallback'] === undefined ? undefined : Boundary.text(entry['fallback'], 16384);
        const value: string | undefined = Object.hasOwn(process.env, name)
            ? process.env[name]
            : undefined;
        if (value === undefined || (value.length === 0 && fallback !== undefined)) {
            if (fallback === undefined) {
                throw new Error('MCP environment credential is missing');
            }
            return fallback;
        }
        return Boundary.text(value, 16384);
    }
}
