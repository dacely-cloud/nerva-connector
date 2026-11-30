// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { execFile } from 'node:child_process';
import { join, win32 } from 'node:path';
import { HostMcpOAuthOptions } from '../host/HostMcpOAuthOptions.js';

export type ConnectorMcpOpenBrowser = (url: URL) => Promise<boolean>;

/** Dispatch a validated sign-in URL to the desktop's default browser. */
export class ConnectorMcpBrowser {
    public static async open(url: URL): Promise<boolean> {
        const target: string = HostMcpOAuthOptions.url(url).href;
        if (process.platform === 'win32') {
            const root: string | undefined = process.env['SystemRoot'];
            if (root === undefined || !win32.isAbsolute(root) || win32.resolve(root) !== root) {
                return false;
            }
            return await this.#open(
                join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
                [
                    '-NoProfile',
                    '-NonInteractive',
                    '-Command',
                    'Start-Process -FilePath $env:NERVA_MCP_BROWSER_URL',
                ],
                { ...process.env, NERVA_MCP_BROWSER_URL: target },
            );
        }
        return await this.#open(
            process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open',
            [target],
            process.env,
        );
    }

    static #open(
        command: string,
        args: readonly string[],
        env: NodeJS.ProcessEnv,
    ): Promise<boolean> {
        return new Promise<boolean>((resolve: (opened: boolean) => void): void => {
            execFile(
                command,
                args,
                { env, windowsHide: true, timeout: 5000, maxBuffer: 4096 },
                (error: Error | null): void => resolve(error === null),
            );
        });
    }
}
