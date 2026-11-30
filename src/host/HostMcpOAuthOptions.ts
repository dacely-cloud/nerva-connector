// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    McpConfigOAuth,
    type McpConfigOAuthOptions,
} from 'nerva-connector-protocol/protocol/McpConfigOAuth.js';

export type HostMcpOAuthLogin = McpConfigOAuthOptions;

/** The command and setup wizard share sign-in settings. Secrets use a separate private input. */
export class HostMcpOAuthOptions {
    static readonly #flags = new Map<string, keyof HostMcpOAuthLogin>([
        ['--scope', 'scope'],
        ['--client-id', 'clientId'],
        ['--client-metadata-url', 'clientMetadataUrl'],
        ['--callback-port', 'callbackPort'],
        ['--redirect-uri', 'redirectUri'],
        ['--client-auth', 'clientAuth'],
        ['--grant-type', 'grantType'],
    ]);

    /** Browser and OAuth endpoints permit HTTPS and local HTTP only. */
    public static url(raw: string | URL): URL {
        const url: URL = new URL(raw);
        if (
            (url.protocol !== 'https:' &&
                !(
                    url.protocol === 'http:' &&
                    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
                )) ||
            url.username ||
            url.password ||
            url.hash
        ) {
            throw new Error('MCP OAuth requires HTTPS or an HTTP loopback URL');
        }
        return url;
    }

    public static read(raw: unknown): HostMcpOAuthLogin {
        return McpConfigOAuth.read(raw);
    }

    public static fromFlags(flags: readonly string[]): HostMcpOAuthLogin {
        const options: Map<string, string | number> = new Map();
        for (let index: number = 0; index < flags.length; index += 2) {
            const key: keyof HostMcpOAuthLogin | undefined = this.#flags.get(flags[index] ?? '');
            const value: string | undefined = flags[index + 1];
            if (key === undefined || value === undefined || value === '' || options.has(key)) {
                throw new Error('Invalid or repeated OAuth option');
            }
            options.set(key, key === 'callbackPort' ? Number(value) : value);
        }
        return this.read(Object.fromEntries(options));
    }

    public static flags(options: HostMcpOAuthLogin): readonly string[] {
        const flags: string[] = [];
        for (const [flag, key] of this.#flags) {
            const value: string | number | undefined = options[key];
            if (value !== undefined) {
                flags.push(flag, value.toString());
            }
        }
        return flags;
    }
}
