// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    HostMcpOAuth,
    type HostMcpOAuthAuthorization,
    type HostMcpOAuthBrowser,
} from './HostMcpOAuth.ts';
import { HostMcpOAuthOptions, type HostMcpOAuthLogin } from './HostMcpOAuthOptions.ts';
import {
    HostMcpOAuthApprovalCodec,
    type HostMcpOAuthApproval,
    type HostMcpOAuthProvider,
} from './HostMcpOAuthApproval.ts';

export interface HostMcpOAuthCommandEvents {
    readonly browser: HostMcpOAuthAuthorization;
    readonly provider: (provider: HostMcpOAuthProvider) => void;
}
import { HostMcpOAuthDiscovery } from './HostMcpOAuthDiscovery.ts';

const usage: string =
    'Use mcp-auth login|logout URL [--scope SCOPE] [--client-id ID | --client-metadata-url URL] [--callback-port PORT | --redirect-uri URL]';

/** Runs a browser sign-in from the local connector installation. */
export class HostMcpOAuthCommand {
    public static async run(
        args: readonly string[],
        signal: AbortSignal,
        events?: HostMcpOAuthCommandEvents,
    ): Promise<void> {
        const [action, raw, ...flags]: readonly string[] = args;
        if (
            (action !== 'login' &&
                action !== 'logout' &&
                (action !== 'inspect-client' || events === undefined)) ||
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
            if (events === undefined) {
                process.stdout.write('MCP sign-in cleared on this computer.\n');
            }
            return;
        }
        const options: HostMcpOAuthLogin = HostMcpOAuthOptions.fromFlags(flags);
        if (action === 'inspect-client' && events !== undefined) {
            events.provider(await session.provider(options, signal));
            return;
        }
        let approval: HostMcpOAuthApproval | undefined;
        if (options.clientAuth !== undefined) {
            if (events === undefined) {
                throw new Error('Use /mcp for confidential client sign-in');
            }
            approval = await HostMcpOAuthApprovalCodec.read(process.stdin, signal);
        }
        await session.login(
            options,
            signal,
            (browser: HostMcpOAuthBrowser): void => {
                if (events !== undefined) {
                    events.browser(browser.entry);
                } else {
                    process.stdout.write(
                        'Open this URL in a browser on this computer:\n' +
                            browser.authorization.href +
                            '\n',
                    );
                }
            },
            approval,
        );
        if (events === undefined) {
            process.stdout.write('MCP sign-in saved on this computer.\n');
        }
    }
}
