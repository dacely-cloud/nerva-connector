// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { isAbsolute, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { ConnectorHostPlatform } from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { McpStdioLaunch } from 'nerva-connector-protocol/protocol/McpStdioLaunch.js';
import { ProtectedFiles } from '../local/ProtectedFiles.js';
import { HostMcpInputReference } from './HostMcpInputReference.js';

/** Resolve the approved path locally, then read the current file only for the matching launch. */
export class HostMcpEnvironmentFile {
    public static readonly maximumPathBytes = 16384;
    static readonly #maximumBytes = 65536;

    public static path(template: string, workspace: string): string {
        const platform: ConnectorHostPlatform =
            process.platform === 'win32'
                ? ConnectorHostPlatform.Windows
                : process.platform === 'darwin'
                  ? ConnectorHostPlatform.MacOs
                  : ConnectorHostPlatform.Linux;
        const file: string = McpStdioLaunch.path(
            template,
            { directory: workspace, platform },
            (key: string): string | undefined =>
                !HostMcpInputReference.reserved(key) && Object.hasOwn(process.env, key)
                    ? process.env[key]
                    : undefined,
        );
        if (!isAbsolute(file) || Buffer.byteLength(file) > this.maximumPathBytes) {
            throw new Error(
                'An MCP environment file requires a local absolute or workspace-relative path',
            );
        }
        return resolve(file);
    }

    public static async merge(
        path: string,
        configured: Readonly<Record<string, string>>,
    ): Promise<Readonly<Record<string, string>>> {
        let bytes: Buffer | undefined;
        try {
            bytes = await ProtectedFiles.readTrusted(path, this.#maximumBytes, false);
            const content: string = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            if (content.includes('\0')) {
                throw new Error('Invalid MCP environment file text');
            }
            const variables: Map<string, readonly [string, string]> = new Map();
            for (const [key, value] of [
                ...Object.entries(parseEnv(content)),
                ...Object.entries(configured),
            ]) {
                const name: string = process.platform === 'win32' ? key.toUpperCase() : key;
                if (value === undefined || name === HostMcpInputReference.environmentFileKey) {
                    throw new Error('Reserved MCP environment file key');
                }
                variables.set(name, [key, value]);
            }
            return Object.fromEntries(variables.values());
        } catch {
            throw new Error(
                'Cannot load the saved MCP environment file. Check its path, access and contents on this computer.',
            );
        } finally {
            bytes?.fill(0);
        }
    }
}
