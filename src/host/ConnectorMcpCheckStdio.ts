// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { setTimeout as delay } from 'node:timers/promises';
import type { McpConfigStdio } from 'nerva-connector-protocol/protocol/McpConfigInput.js';
import {
    McpStdioLaunch,
    type McpStdioFields,
} from 'nerva-connector-protocol/protocol/McpStdioLaunch.js';
import { HostWorkspace } from './HostWorkspace.js';
import { HostMcpInputReference } from './HostMcpInputReference.js';
import { HostWindowsBuild } from './HostWindowsBuild.js';
import {
    HostMcpProtocol,
    type HostJsonObject,
    type HostJsonValue,
    type HostMcpDiagnosticPeer,
} from './HostMcpProtocol.js';
import { HostProcessFailure, type HostProcessSnapshot } from './HostWorkspaceTypes.js';
import type { ConnectorMcpCheckProgram } from './ConnectorMcpCheckFailure.js';

/** The owned process closed its output before returning the requested response. */
export class ConnectorMcpCheckStdioClosed extends Error {
    public constructor(options?: ErrorOptions) {
        super('The MCP program closed before replying.', options);
    }
}

/** Reuse native Job Object and process-group ownership for temporary stdio checks. */
export class ConnectorMcpCheckStdio implements HostMcpDiagnosticPeer {
    static readonly #stderrBytes: number = 8192;
    static readonly #stderrLines: number = 6;
    #stdout: bigint = 0n;
    #stderr: bigint = 0n;
    #pending: Buffer = Buffer.alloc(0);
    #errors: Buffer = Buffer.alloc(0);
    #ended: boolean = false;
    #launchFailed: boolean = false;
    #exitCode: number | null = null;
    #signal: string | null = null;

    private constructor(
        public readonly workspace: HostWorkspace,
        public readonly processId: string,
    ) {}

    /**
     * Start the configured program under this computer's process ownership.
     *
     * @param directory - The workspace the program starts in
     * @param configuration - One stdio server configuration
     * @param signal - Cancels the check; every later read and write is refused once it aborts
     * @param timeoutMs - How long the program may run before it is stopped
     * @returns A peer that exchanges JSON-RPC lines with the program
     */
    public static async open(
        directory: string,
        configuration: McpConfigStdio,
        signal: AbortSignal,
        timeoutMs: number,
    ): Promise<ConnectorMcpCheckStdio> {
        if (configuration.envFile !== undefined) {
            throw new Error(HostMcpInputReference.environmentFileImport);
        }
        const launch: McpStdioFields = McpStdioLaunch.deviceEnvelope(
            {
                command: configuration.command,
                args: configuration.args ?? [],
                env: configuration.env ?? {},
                ...(configuration.inheritEnvironment === undefined
                    ? {}
                    : { inheritEnvironment: configuration.inheritEnvironment }),
                cwd: configuration.cwd ?? null,
            },
            directory,
        );
        const windowsLauncher: string | undefined =
            process.platform === 'win32' ? await HostWindowsBuild.verifiedExecutable() : undefined;
        const workspace: HostWorkspace = await HostWorkspace.create({
            directory,
            authorization: {
                authorize: (): Promise<void> => {
                    signal.throwIfAborted();
                    return Promise.resolve();
                },
            },
            ...(windowsLauncher === undefined ? {} : { windowsLauncher }),
        });
        try {
            const start: HostProcessSnapshot = await workspace.start({
                executable: launch.command,
                arguments: launch.args,
                directory: launch.cwd,
                environment: launch.env,
                shell: null,
                command: null,
                timeoutMs,
            });
            return new ConnectorMcpCheckStdio(workspace, start.processId);
        } catch (error: unknown) {
            await workspace[Symbol.asyncDispose]();
            throw error;
        }
    }

    /** What the check has seen of the program: its last error-output lines and how it ended. */
    public get program(): ConnectorMcpCheckProgram {
        const lines: readonly string[] = new TextDecoder('utf-8')
            .decode(this.#errors)
            .split(/\r?\n|\r/u)
            .map((line: string): string => line.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim())
            .filter((line: string): boolean => line !== '');
        return {
            stderr: lines
                .slice(-ConnectorMcpCheckStdio.#stderrLines)
                .map((line: string): string =>
                    line.length > 200 ? line.slice(0, 199) + '…' : line,
                ),
            exited: this.#ended,
            launchFailed: this.#launchFailed,
            exitCode: this.#exitCode,
            signal: this.#signal,
        };
    }

    public async send(message: HostJsonObject, signal: AbortSignal): Promise<unknown> {
        try {
            await this.workspace.input(
                this.processId,
                Buffer.from(JSON.stringify(message) + '\n'),
                false,
            );
        } catch (caught: unknown) {
            const output: HostProcessSnapshot = await this.#read();
            if (!output.running) {
                throw new ConnectorMcpCheckStdioClosed({ cause: caught });
            }
            throw caught;
        }
        const id: HostJsonValue | undefined = message['id'];
        if (id === undefined) {
            return undefined;
        }
        for (;;) {
            signal.throwIfAborted();
            const output: HostProcessSnapshot = await this.#read();
            if (
                output.stdout.truncated ||
                this.#pending.length + output.stdout.bytes.length > HostMcpProtocol.maximumBytes
            ) {
                throw new Error('The MCP response exceeds the diagnostic size limit.');
            }
            this.#pending = Buffer.concat([this.#pending, output.stdout.bytes]);
            let newline: number = this.#pending.indexOf(10);
            while (newline !== -1) {
                const line: string = ConnectorMcpCheckStdio.#text(
                    this.#pending.subarray(0, newline),
                );
                this.#pending = this.#pending.subarray(newline + 1);
                if (line.trim() !== '') {
                    const response: unknown = ConnectorMcpCheckStdio.#parse(line);
                    if (HostMcpProtocol.matches(response, id)) {
                        return response;
                    }
                }
                newline = this.#pending.indexOf(10);
            }
            if (!output.running && this.#stdout === output.stdout.endOffset) {
                throw new ConnectorMcpCheckStdioClosed();
            }
            await delay(25, undefined, { signal });
        }
    }

    /** JSON-RPC over stdio is UTF-8; other bytes mean the program is not speaking the protocol. */
    static #text(bytes: Buffer): string {
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (caught: unknown) {
            throw new Error('The MCP program printed output that is not UTF-8 text.', {
                cause: caught,
            });
        }
    }

    /**
     * A stdio MCP program may write only JSON-RPC messages to its output.
     *
     * @remarks
     * A batch file without `@echo off`, a banner or a log line on stdout breaks the protocol. The failure quotes
     * the start of that line so the user can see what the program printed.
     */
    static #parse(line: string): unknown {
        try {
            return JSON.parse(line);
        } catch (caught: unknown) {
            const shown: string = line.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();
            throw new Error(
                'The MCP program printed text that is not a JSON-RPC message: "' +
                    (shown.length > 80 ? shown.slice(0, 79) + '…' : shown) +
                    '"',
                { cause: caught },
            );
        }
    }

    /** Read new output and keep a bounded tail of the program's error output and its exit status. */
    async #read(): Promise<HostProcessSnapshot> {
        const output: HostProcessSnapshot = await this.workspace.output(
            this.processId,
            this.#stdout,
            this.#stderr,
            16384,
        );
        this.#stdout = output.stdout.nextOffset;
        this.#stderr = output.stderr.nextOffset;
        if (output.stderr.bytes.length > 0) {
            const errors: Buffer = Buffer.concat([this.#errors, output.stderr.bytes]);
            this.#errors = errors.subarray(
                Math.max(0, errors.length - ConnectorMcpCheckStdio.#stderrBytes),
            );
        }
        if (!output.running) {
            this.#ended = output.treeRunning !== true;
            this.#launchFailed = output.failure === HostProcessFailure.Launch;
            this.#exitCode = output.exitCode;
            this.#signal = output.signal;
        }
        return output;
    }

    public async [Symbol.asyncDispose](): Promise<void> {
        await this.workspace[Symbol.asyncDispose]();
    }
}
