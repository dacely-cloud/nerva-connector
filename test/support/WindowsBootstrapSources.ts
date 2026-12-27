// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConnectorBootstrapWindowsBuild } from '../../script/ConnectorBootstrapWindowsBuild.ts';
import { ConnectorWindowsSources } from '../../script/ConnectorWindowsSources.ts';

/** Supply the publisher's compiled policy to fixtures in their owned scratch directory. */
export async function windowsBootstrapSources(directory: string): Promise<readonly string[]> {
    const policy: string = join(directory, 'ConnectorReleaseLimits.cs');
    await writeFile(policy, ConnectorBootstrapWindowsBuild.generatedSource, {
        flag: 'wx',
        mode: 0o600,
    });
    return [...ConnectorWindowsSources.bootstrap, policy];
}
