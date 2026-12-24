// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { HostProcessLaunchOptions } from './HostProcessLaunch.js';

/** Recognizes a terminal opened on a shell that only waits for commands, unlike one that runs a program or script. */
export class HostShellPrompt {
    static readonly #shell: RegExp = /^(?:(?:ba|z|fi|da|k)?sh|powershell|pwsh|cmd)(?:\.exe)?$/iu;
    static readonly #option: RegExp =
        /^(?:-[il]+|--(?:login|interactive|norc|noprofile)|-(?:nologo|noprofile|noexit)|\/[adqu])$/iu;

    /**
     * @param launch - The prepared program and arguments of a terminal
     * @returns Whether the program is a shell given nothing to run
     */
    public static opened(launch: HostProcessLaunchOptions): boolean {
        const name: string = launch.executable.split(/[\\/]/u).at(-1) ?? '';
        return (
            this.#shell.test(name) &&
            launch.arguments.every((value: string): boolean => this.#option.test(value))
        );
    }
}
