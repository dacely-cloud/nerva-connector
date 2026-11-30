// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { isBuiltin } from 'node:module';
import { resolve } from 'node:path';
import { rolldown, type RolldownBuild, type OutputChunk, type OutputAsset } from 'rolldown';
import { readFile } from 'node:fs/promises';
import type { WindowsStateArtifact } from '../src/windows/WindowsStateArtifact.ts';
import { ConnectorWindowsArtifact } from './ConnectorWindowsArtifact.ts';
import { ConnectorBuildArtifact } from './ConnectorBuildArtifact.ts';

/** One stable process-owner worker is part of the intentional connector application assets. */
export class ConnectorHostWorkerBuild {
    /** Bundle only local runtime code and builtin imports, pruning no outputs belonging to other tasks. */
    public static async build(
        destination: string,
        windows: WindowsStateArtifact | null,
    ): Promise<void> {
        const licenses: string[] = [];
        for (const [name, file] of [
            ['oauth4webapi', 'LICENSE.md'],
            ['ws', 'LICENSE'],
        ] as const) {
            const license: string = await readFile(resolve('node_modules', name, file), 'utf8');
            if (license.includes('*/')) {
                throw new Error('Unsupported worker license notice');
            }
            licenses.push('/** ' + name + ' license:\n' + license + '\n*/');
        }
        const bundle: RolldownBuild = await rolldown({
            input: resolve('src/host/HostProcessWorker.ts'),
            platform: 'node',
            plugins: [ConnectorWindowsArtifact.plugin(windows)],
            transform: {
                define: {
                    'process.env.WS_NO_BUFFER_UTIL': JSON.stringify('1'),
                    'process.env.WS_NO_UTF_8_VALIDATE': JSON.stringify('1'),
                },
            },
            external: (id: string): boolean => isBuiltin(id),
        });
        try {
            const result: Awaited<ReturnType<RolldownBuild['generate']>> = await bundle.generate({
                format: 'esm',
                codeSplitting: false,
                minify: true,
                sourcemap: false,
                banner: licenses.join('\n'),
            });
            const chunk: OutputChunk | OutputAsset | undefined = result.output[0];
            if (
                result.output.length !== 1 ||
                chunk?.type !== 'chunk' ||
                chunk.dynamicImports.length !== 0 ||
                !chunk.imports.every((id: string): boolean => isBuiltin(id)) ||
                Buffer.byteLength(chunk.code) > 262144
            ) {
                throw new Error('Invalid host process worker artifact');
            }
            await ConnectorBuildArtifact.publish(destination, chunk.code, 0o700);
        } finally {
            await bundle.close();
        }
    }
}
