// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { expect, it } from 'vitest';
import { HostWindowsBuild } from '../src/host/HostWindowsBuild.js';
import type { WindowsStateArtifact } from '../src/windows/WindowsStateArtifact.js';
import { WindowsStateArtifactFile } from '../src/windows/WindowsStateArtifactFile.js';
import { WindowsStateBuild } from '../src/windows/WindowsStateBuild.js';
import {
    WindowsFrameworkBinding,
    type WindowsFrameworkBindingReport,
} from './support/WindowsFrameworkBinding.js';

it.skipIf(process.platform !== 'win32' || process.env['NERVA_WINDOWS_BINDING_AUDIT'] !== '1')(
    'actual .NET Framework JIT binds every method of the built host and state helpers',
    async (): Promise<void> => {
        const state: WindowsStateArtifact | null = await WindowsStateBuild.read();
        if (state === null) {
            throw new Error('The Windows state helper has not been built');
        }
        await WindowsStateArtifactFile.verify(WindowsStateBuild.executable(), state);
        const report: WindowsFrameworkBindingReport = await WindowsFrameworkBinding.audit([
            await HostWindowsBuild.verifiedExecutable(),
            WindowsStateBuild.executable(),
        ]);
        expect(report.failures).toEqual([]);
        expect(report.skipped).toBe(0);
        expect(report.prepared).toBeGreaterThan(300);
    },
    180000,
);
