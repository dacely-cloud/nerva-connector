// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { WindowsStateBuild } from './WindowsStateBuild.js';
import { WindowsStateArtifactFile } from './WindowsStateArtifactFile.js';
import type { WindowsStateArtifact } from './WindowsStateArtifact.js';
import { WindowsStateError, WindowsStateFailure } from './WindowsStateProtocol.js';

/** Windows launches a normal compiled sidecar after checking its bounded bytes against the app's build pin. */
export class WindowsStateExecutable {
    /** The bundle chooses a fixed adjacent executable and pins its digest at build time. */
    public static async path(): Promise<string> {
        let artifact: WindowsStateArtifact | null;
        try {
            artifact = await WindowsStateBuild.read();
        } catch (cause: unknown) {
            const failure: WindowsStateError = new WindowsStateError(
                WindowsStateFailure.HelperUntrusted,
            );
            failure.cause = cause;
            throw failure;
        }
        if (artifact === null) {
            throw new WindowsStateError(WindowsStateFailure.HelperMissing);
        }
        const path: string = WindowsStateBuild.executable();
        await this.verify(path, artifact);
        return path;
    }

    /** Only fixed safe failure categories reach the UI; file contents and paths are not diagnostics. */
    public static async verify(path: string, artifact: WindowsStateArtifact): Promise<void> {
        try {
            await WindowsStateArtifactFile.verify(path, artifact);
        } catch (caught: unknown) {
            const failure: WindowsStateError = new WindowsStateError(
                caught instanceof Error && 'code' in caught && caught.code === 'ENOENT'
                    ? WindowsStateFailure.HelperMissing
                    : WindowsStateFailure.HelperUntrusted,
            );
            failure.cause = caught;
            throw failure;
        }
    }
}
