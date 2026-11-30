// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { HostMcpInputReference } from './HostMcpInputReference.ts';
import { ExecutionMachineBoundary as Boundary } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';
import {
    McpConfigHeaderEnvironment,
    type McpConfigHeaderPart,
} from 'nerva-connector-protocol/protocol/McpConfigHeaderEnvironment.js';

/** Expand configured header templates inside the selected device's native worker. */
export class HostMcpHeaderEnvironment {
    public static async apply(headers: Headers, raw: unknown, url: URL): Promise<void> {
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
        const templates: Map<string, readonly McpConfigHeaderPart[]> = new Map();
        const references: Set<string> = new Set();
        for (const [name, parts] of Object.entries(Boundary.record(raw, names))) {
            if (
                !headers.has(name) ||
                name !== name.toLowerCase() ||
                McpConfigHeaderEnvironment.controlled(name)
            ) {
                throw new Error(
                    'MCP header templates cannot override transport-controlled headers',
                );
            }
            const validated: readonly McpConfigHeaderPart[] =
                McpConfigHeaderEnvironment.stored(parts);
            for (const part of validated) {
                if (typeof part !== 'string' && HostMcpInputReference.reserved(part.name)) {
                    references.add(part.name);
                }
            }
            templates.set(name, validated);
        }
        const answers: ReadonlyMap<string, string> =
            references.size === 0
                ? new Map<string, string>()
                : await (
                      await import('./HostMcpInputStore.ts')
                  ).HostMcpInputStore.resolve(
                      [...references],
                      HostMcpInputReference.networkTarget(url),
                  );
        for (const [name, parts] of templates) {
            let value: string = '';
            for (const part of parts) {
                value = Boundary.text(value + this.#part(part, answers), 16384);
            }
            headers.set(name, value);
        }
    }

    static #part(part: McpConfigHeaderPart, answers: ReadonlyMap<string, string>): string {
        if (typeof part === 'string') {
            return part;
        }
        const value: string | undefined = HostMcpInputReference.reserved(part.name)
            ? answers.get(part.name)
            : Object.hasOwn(process.env, part.name)
              ? process.env[part.name]
              : undefined;
        if (value === undefined || (value.length === 0 && part.fallback !== undefined)) {
            if (part.fallback === undefined || HostMcpInputReference.reserved(part.name)) {
                throw new Error('MCP environment credential is missing');
            }
            return part.fallback;
        }
        return Boundary.text(value, 16384);
    }
}
