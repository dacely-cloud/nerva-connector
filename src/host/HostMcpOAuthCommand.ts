// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    HostMcpOAuth,
    type HostMcpOAuthAuthorization,
    type HostMcpOAuthBrowser,
} from './HostMcpOAuth.ts';
import { HostMcpOAuthOptions } from './HostMcpOAuthOptions.ts';
import { HostMcpOAuthDiscovery } from './HostMcpOAuthDiscovery.ts';

const usage: string =
    'Use mcp-auth login|logout URL [--scope SCOPE] [--client-id ID | --client-metadata-url URL] [--callback-port PORT | --redirect-uri URL]';

/** Runs a browser sign-in from the local connector installation. */
export class HostMcpOAuthCommand {
    public static async run(
        args: readonly string[],
        signal: AbortSignal,
        notify?: HostMcpOAuthAuthorization,
    ): Promise<void> {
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
            if (notify === undefined) {
                process.stdout.write('MCP sign-in cleared on this computer.\n');
            }
            return;
        }
        await session.login(
            HostMcpOAuthOptions.fromFlags(flags),
            signal,
            (browser: HostMcpOAuthBrowser): void => {
                if (notify !== undefined) {
                    notify(browser.entry);
                } else {
                    process.stdout.write(
                        'Open this URL in a browser on this computer:\n' +
                            browser.authorization.href +
                            '\n',
                    );
                }
            },
        );
        if (notify === undefined) {
            process.stdout.write('MCP sign-in saved on this computer.\n');
        }
    }
}
