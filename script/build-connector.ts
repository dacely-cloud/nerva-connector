// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { rolldown, type RolldownBuild, type OutputChunk, type OutputAsset } from 'rolldown';
import { isBuiltin } from 'node:module';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { ConnectorBuildNotices } from './ConnectorBuildNotices.ts';
import { ConnectorBuildPaths } from './ConnectorBuildPaths.ts';
import { shareBundleStrings } from './ConnectorBundleStrings.ts';
import { ConnectorBundleResolution } from './ConnectorBundleResolution.ts';
import { ConnectorBuildArtifact } from './ConnectorBuildArtifact.ts';
import { ConnectorWindowsArtifact } from './ConnectorWindowsArtifact.ts';
import { ConnectorWindowsBuild } from './ConnectorWindowsBuild.ts';
import { ConnectorHostWindowsBuild } from './ConnectorHostWindowsBuild.ts';
import { ConnectorHostWorkerBuild } from './ConnectorHostWorkerBuild.ts';
import { WindowsStateArtifactFile } from '../src/windows/WindowsStateArtifactFile.ts';
import type { WindowsStateArtifact } from '../src/windows/WindowsStateArtifact.ts';
import { ConnectorReleaseLimits } from '../src/install/ConnectorReleaseLimits.ts';
import { ConnectorLinuxArtifact } from './ConnectorLinuxArtifact.ts';
import { HostLinuxBuild } from '../src/host/HostLinuxBuild.ts';
import type { HostLinuxArtifact } from '../src/host/HostLinuxArtifact.ts';
import { ConnectorNativeFormat } from '../src/runtime/ConnectorNativeFormat.ts';

import { CircularDependencies } from './CircularDependencies.ts';

CircularDependencies.check();

/** Builds one deliberate communication artifact in memory; no installed SDK, controller source or dependency tree is copied. */
const supplied: readonly string[] = process.argv.slice(2);
const windows: boolean = process.platform === 'win32' || supplied.includes('--windows');
if (supplied.filter((argument: string): boolean => argument === '--windows').length > 1) {
    throw new Error('Windows build target may be selected only once');
}
const options: readonly string[] = supplied.filter(
    (argument: string): boolean => argument !== '--windows',
);
const stagedNative: boolean = options[0] === '--staged-native';
// A cross-built desktop payload must validate helper bytes and notices against
// the target CPU. Standalone builds always retain their native target.
const cross: boolean = stagedNative && options[1] === '--arch';
const architecture: string | undefined = cross ? options[2] : process.arch;
if (architecture !== 'arm64' && architecture !== 'x64') {
    throw new Error('Expected an x64 or arm64 connector target');
}
const args: readonly string[] = stagedNative ? options.slice(cross ? 3 : 1) : options;
if (stagedNative && args.length === 0) {
    throw new Error('Use --staged-native with an explicit --output path');
}
if (args.length !== 0 && (args.length !== 2 || args[0] !== '--output' || args[1] === undefined)) {
    throw new Error(
        'Use --output with an owned connector artifact path, or no arguments for build/nerva-connector.mjs',
    );
}
const destination: string = resolve(args[1] ?? 'build/nerva-connector.mjs');
if (!destination.endsWith('.mjs')) {
    throw new Error('Connector artifacts require an explicit .mjs destination');
}
if (args.length === 0) {
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
}

/** Pin the final staged helper, including the publisher's Mach-O signature, without changing standalone build outputs. */
async function stagedHelper(): Promise<HostLinuxArtifact> {
    const path: string = resolve(dirname(destination), 'nerva-connector-exec');
    const status: Awaited<ReturnType<typeof lstat>> = await lstat(path);
    if (!status.isFile() || status.size < 64 || status.size > 16777216) {
        throw new Error('Expected a bounded regular terminal helper beside the connector output');
    }
    const bytes: Buffer = await readFile(path);
    if (
        bytes.byteLength !== status.size ||
        !ConnectorNativeFormat.matches(bytes, process.platform, architecture)
    ) {
        throw new Error('Staged terminal helper differs from the build target');
    }
    return { bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** NSIS must see an already signed executable. Pin the signed bytes before bundling either consumer. */
async function signWindowsHelper(
    path: string,
    artifact: WindowsStateArtifact,
    thumbprint: string,
): Promise<WindowsStateArtifact> {
    const root: string | undefined = process.env['SystemRoot'];
    if (process.platform !== 'win32' || !root || !/^[a-f0-9]{40}$/iu.test(thumbprint)) {
        throw new Error('Expected a Windows signing certificate thumbprint on a Windows builder');
    }
    await WindowsStateArtifactFile.verify(path, artifact);
    await promisify(execFile)(
        resolve(root, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            [
                "$ErrorActionPreference = 'Stop'",
                "$cert = Get-Item -LiteralPath ('Cert:\\CurrentUser\\My\\' + $env:NERVA_WINDOWS_CERTIFICATE_THUMBPRINT)",
                "$result = Set-AuthenticodeSignature -LiteralPath $env:NERVA_HELPER -Certificate $cert -HashAlgorithm SHA256 -TimestampServer 'http://timestamp.digicert.com'",
                '$signature = Get-AuthenticodeSignature -LiteralPath $env:NERVA_HELPER',
                "if ($result.Status -ne 'Valid' -or $signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $cert.Thumbprint -or !$signature.TimeStamperCertificate) { throw 'Invalid helper signature' }",
            ].join('\n'),
        ],
        {
            env: { ...process.env, NERVA_HELPER: path },
            timeout: 120000,
            maxBuffer: 16384,
            windowsHide: true,
        },
    );
    const bytes: Buffer = await readFile(path);
    const signed: WindowsStateArtifact = {
        bytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        sourceSha256: artifact.sourceSha256,
    };
    await WindowsStateArtifactFile.verify(path, signed);
    return signed;
}
const licensesByPackage: Readonly<Record<string, string>> = {
    '@dacely/noble-post-quantum': 'LICENSE',
    '@noble/hashes': 'LICENSE',
    '@noble/curves': 'LICENSE',
    'nerva-connector-protocol': 'LICENSE',
    'jsonc-parser': 'LICENSE.md',
    'smol-toml': 'LICENSE',
};
const packages: readonly string[] = Object.keys(licensesByPackage);
const licenses: string[] = [];
const shebang: string = '#!/usr/bin/env node\n';
const noticeTarget: string = ConnectorBuildNotices.target(
    windows ? 'win32' : process.platform,
    architecture,
);
const [noticeBytes, lockBytes]: readonly [Buffer, Buffer] = await Promise.all([
    readFile(resolve('native', ConnectorBuildNotices.file(noticeTarget))),
    readFile(resolve('native/Cargo.lock')),
]);
const nativeNotices: string = ConnectorBuildNotices.prepare(noticeBytes, lockBytes, noticeTarget);
for (const [name, file] of Object.entries(licensesByPackage)) {
    const license: string = await readFile(resolve('node_modules', name, file), 'utf8');
    if (license.includes('*/')) {
        throw new Error('Unsupported embedded dependency license');
    }
    licenses.push('/** ' + name + ' license:\n' + license + '\n*/');
}
let windowsArtifact: WindowsStateArtifact | null = null;
let hostArtifact: WindowsStateArtifact | null = null;
if (windows) {
    const nativeDirectory: string = stagedNative ? dirname(destination) : resolve('build');
    await mkdir(nativeDirectory, { recursive: true, mode: 0o700 });
    windowsArtifact = await ConnectorWindowsBuild.build(nativeDirectory);
    hostArtifact = await ConnectorHostWindowsBuild.build(nativeDirectory);
    const thumbprint: string | undefined = process.env['NERVA_WINDOWS_CERTIFICATE_THUMBPRINT'];
    if (stagedNative && thumbprint) {
        windowsArtifact = await signWindowsHelper(
            resolve(nativeDirectory, 'nerva-connector-state.exe'),
            windowsArtifact,
            thumbprint,
        );
        hostArtifact = await signWindowsHelper(
            resolve(nativeDirectory, 'nerva-connector-host.exe'),
            hostArtifact,
            thumbprint,
        );
    }
    if (dirname(destination) !== nativeDirectory) {
        const bytes: Buffer = await WindowsStateArtifactFile.read(
            resolve(nativeDirectory, 'nerva-connector-state.exe'),
            windowsArtifact,
        );
        await ConnectorBuildArtifact.publish(
            resolve(dirname(destination), 'nerva-connector-state.exe'),
            bytes,
            0o700,
        );
        await ConnectorBuildArtifact.publish(
            resolve(dirname(destination), 'nerva-connector-state.json'),
            JSON.stringify(windowsArtifact) + '\n',
            0o600,
        );
        await ConnectorBuildArtifact.publish(
            resolve(dirname(destination), 'nerva-connector-host.exe'),
            await WindowsStateArtifactFile.read(
                resolve(nativeDirectory, 'nerva-connector-host.exe'),
                hostArtifact,
            ),
            0o700,
        );
        await ConnectorBuildArtifact.publish(
            resolve(dirname(destination), 'nerva-connector-host.json'),
            JSON.stringify(hostArtifact) + '\n',
            0o600,
        );
    }
}
await ConnectorHostWorkerBuild.build(
    resolve(dirname(destination), 'nerva-connector-host-worker.mjs'),
    windowsArtifact,
);
const bundle: RolldownBuild = await rolldown({
    input: resolve(stagedNative ? 'src/desktop/Main.ts' : 'src/cli/Main.ts'),
    platform: 'node',
    resolve: { alias: ConnectorBundleResolution.aliases() },
    plugins: [
        ConnectorWindowsArtifact.plugin(windowsArtifact, hostArtifact),
        ConnectorLinuxArtifact.plugin(
            windows ? null : stagedNative ? await stagedHelper() : await HostLinuxBuild.read(),
        ),
    ],
    external: (id: string): boolean => isBuiltin(id),
});
try {
    const result: Awaited<ReturnType<RolldownBuild['generate']>> = await bundle.generate({
        format: 'esm',
        codeSplitting: false,
        sourcemap: false,
        minify: true,
        comments: { legal: true, annotation: false, jsdoc: false },
        banner: shebang,
    });
    if (result.output.length !== 1) {
        throw new Error('Connector artifact must be one self-contained communication module');
    }
    const chunk: OutputChunk | OutputAsset | undefined = result.output[0];
    if (chunk === undefined || chunk.type !== 'chunk' || !chunk.code.startsWith(shebang)) {
        throw new Error('Connector artifact is missing its native Node entry point');
    }
    const code: string =
        shebang + licenses.join('\n') + '\n' + shareBundleStrings(chunk.code.slice(shebang.length));
    const artifactBytes: number = Buffer.byteLength(code);
    if (artifactBytes > ConnectorReleaseLimits.applicationBytes) {
        throw new Error(
            'Connector communication artifact is ' +
                artifactBytes.toString() +
                ' bytes; maximum is ' +
                ConnectorReleaseLimits.applicationBytes.toString(),
        );
    }
    if (
        !chunk.imports.every((id: string): boolean => isBuiltin(id)) ||
        chunk.dynamicImports.length !== 0
    ) {
        throw new Error('Connector artifact must depend only on the Node runtime');
    }
    for (const moduleId of Object.keys(chunk.modules)) {
        if (moduleId.startsWith('\0') || moduleId === resolve('package.json')) {
            continue;
        }
        if (
            !ConnectorBuildPaths.contains(resolve('src'), moduleId) &&
            !packages.some((name: string): boolean =>
                ConnectorBuildPaths.contains(resolve('node_modules', name), moduleId),
            )
        ) {
            throw new Error('Unexpected module in standalone connector communication artifact');
        }
    }

    await ConnectorBuildArtifact.publish(destination, code, 0o700);
    await ConnectorBuildArtifact.publish(
        ConnectorBuildPaths.notices(destination),
        nativeNotices,
        0o600,
    );
    process.stdout.write(
        JSON.stringify({
            artifactBytes,
            modules: Object.keys(chunk.modules).length,
        }) + '\n',
    );
} finally {
    await bundle.close();
}
