// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ExecutionMachineBoundary as Boundary } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';
import { HostMcpOAuth } from './HostMcpOAuth.ts';
import { HostMcpOAuthDiscovery } from './HostMcpOAuthDiscovery.ts';

const usage: string =
    'Use mcp-auth login|logout URL [--scope SCOPE] [--client-id ID | --client-metadata-url URL] [--callback-port PORT]';

/** Runs a browser sign-in from the local connector installation. */
export class HostMcpOAuthCommand {
    public static async run(args: readonly string[], signal: AbortSignal): Promise<void> {
        const [action, raw, ...flags]: readonly string[] = args;
        if (
            (action !== 'login' && action !== 'logout') ||
            raw === undefined ||
            flags.length % 2 !== 0
        ) {
            throw new Error(usage);
        }
        const session: HostMcpOAuth = new HostMcpOAuth(HostMcpOAuthDiscovery.url(raw));
        if (action === 'logout') {
            if (flags.length !== 0) {
                throw new Error(usage);
            }
            await session.logout();
            process.stdout.write('MCP sign-in cleared on this computer.\n');
            return;
        }
        const options: Map<string, string> = new Map();
        for (let index: number = 0; index < flags.length; index += 2) {
            const flag: string = Boundary.text(flags[index], 32);
            const value: string = Boundary.text(flags[index + 1], 4096);
            if (
                options.has(flag) ||
                !['--scope', '--client-id', '--client-metadata-url', '--callback-port'].includes(
                    flag,
                ) ||
                value === ''
            ) {
                throw new Error(usage);
            }
            options.set(flag, value);
        }
        const scope: string | undefined = options.get('--scope');
        const clientId: string | undefined = options.get('--client-id');
        const rawMetadata: string | undefined = options.get('--client-metadata-url');
        const port: string | undefined = options.get('--callback-port');
        const metadata: URL | undefined =
            rawMetadata === undefined ? undefined : HostMcpOAuthDiscovery.url(rawMetadata);
        if (
            metadata !== undefined &&
            (clientId !== undefined || metadata.protocol !== 'https:' || metadata.pathname === '/')
        ) {
            throw new Error(usage);
        }
        const callbackPort: number | undefined =
            port === undefined ? undefined : Boundary.count(Number(port), 1, 65535);
        await session.login(
            {
                ...(scope === undefined ? {} : { scope }),
                ...(clientId === undefined ? {} : { clientId }),
                ...(metadata === undefined ? {} : { clientMetadataUrl: metadata.href }),
                ...(callbackPort === undefined ? {} : { callbackPort }),
            },
            signal,
        );
    }
}
