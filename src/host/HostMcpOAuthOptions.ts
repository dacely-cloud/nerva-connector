// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ExecutionMachineBoundary as Boundary } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';

export interface HostMcpOAuthLogin {
    readonly scope?: string;
    readonly clientId?: string;
    readonly clientMetadataUrl?: string;
    readonly callbackPort?: number;
}

/** The command and setup wizard use the same public-client options. */
export class HostMcpOAuthOptions {
    static readonly #flags = new Map<string, keyof HostMcpOAuthLogin>([
        ['--scope', 'scope'],
        ['--client-id', 'clientId'],
        ['--client-metadata-url', 'clientMetadataUrl'],
        ['--callback-port', 'callbackPort'],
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
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error('OAuth options must be a JSON object');
        }
        const keys: readonly string[] = Object.keys(raw);
        if (
            keys.some(
                (key: string): boolean =>
                    ![...this.#flags.values()].some(
                        (option: keyof HostMcpOAuthLogin): boolean => option === key,
                    ),
            )
        ) {
            throw new Error('Use scope, clientId, clientMetadataUrl or callbackPort for OAuth');
        }
        const options: Readonly<Record<string, unknown>> = Boundary.record(raw, keys);
        const scope: string | undefined = this.#text(options['scope']);
        const clientId: string | undefined = this.#text(options['clientId']);
        const metadata: string | undefined = this.#text(options['clientMetadataUrl']);
        const port: number | undefined =
            options['callbackPort'] === undefined
                ? undefined
                : Boundary.count(options['callbackPort'], 1, 65535);
        let clientMetadataUrl: string | undefined;
        if (metadata !== undefined) {
            const url: URL | null = URL.parse(metadata);
            if (
                clientId !== undefined ||
                url?.protocol !== 'https:' ||
                url.pathname === '/' ||
                url.username ||
                url.password ||
                url.hash
            ) {
                throw new Error(
                    'Use one public OAuth client ID or an HTTPS client metadata document',
                );
            }
            clientMetadataUrl = url.href;
        }
        return {
            ...(scope === undefined ? {} : { scope }),
            ...(clientId === undefined ? {} : { clientId }),
            ...(clientMetadataUrl === undefined ? {} : { clientMetadataUrl }),
            ...(port === undefined ? {} : { callbackPort: port }),
        };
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

    static #text(raw: unknown): string | undefined {
        if (raw === undefined) {
            return undefined;
        }
        const value: string = Boundary.text(raw, 4096);
        if (value === '' || value.includes('\r') || value.includes('\n')) {
            throw new Error('OAuth text options must fit on one line');
        }
        return value;
    }
}
