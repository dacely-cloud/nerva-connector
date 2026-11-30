// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { setTimeout as delay } from 'node:timers/promises';
import {
    McpStdioLaunch,
    type McpStdioFields,
} from 'nerva-connector-protocol/protocol/McpStdioLaunch.js';
import { HostWorkspace } from './HostWorkspace.js';
import { HostWindowsBuild } from './HostWindowsBuild.js';
import {
    HostMcpProtocol,
    type HostJsonObject,
    type HostJsonValue,
    type HostMcpDiagnosticPeer,
} from './HostMcpProtocol.js';
import type { HostProcessSnapshot } from './HostWorkspaceTypes.js';

/** The owned process closed its output before returning the requested response. */
export class ConnectorMcpCheckStdioClosed extends Error {
    public constructor() {
        super('The MCP program closed before replying.');
    }
}

/** Reuse native Job Object and process-group ownership for temporary stdio checks. */
export class ConnectorMcpCheckStdio implements HostMcpDiagnosticPeer {
    #stdout: bigint = 0n;
    #stderr: bigint = 0n;
    #pending: Buffer = Buffer.alloc(0);

    private constructor(
        public readonly workspace: HostWorkspace,
        public readonly processId: string,
    ) {}

    public static async open(
        directory: string,
        server: HostJsonObject,
        signal: AbortSignal,
    ): Promise<ConnectorMcpCheckStdio> {
        if (server['envFile'] !== undefined) {
            throw new Error('Import the MCP environment file through /mcp on this computer');
        }
        const argv: readonly HostJsonValue[] = this.#array(server['command'])
            ? server['command']
            : [server['command'] ?? null, ...(this.#array(server['args']) ? server['args'] : [])];
        const [executable, ...args] = argv.map((value: HostJsonValue): string => this.#text(value));
        if (executable === undefined || executable === '') {
            throw new Error('The MCP command is missing.');
        }
        const rawEnvironment: HostJsonValue = server['env'] ?? server['environment'] ?? {};
        if (
            rawEnvironment === null ||
            typeof rawEnvironment !== 'object' ||
            Array.isArray(rawEnvironment)
        ) {
            throw new Error('MCP environment variables must be an object of strings.');
        }
        const environment: Readonly<Record<string, string>> = Object.fromEntries(
            Object.entries(rawEnvironment).map(
                ([name, value]: [string, HostJsonValue]): [string, string] => [
                    name,
                    this.#text(value),
                ],
            ),
        );
        const launch: McpStdioFields = McpStdioLaunch.deviceEnvelope(
            {
                command: executable,
                args,
                env: environment,
                cwd: typeof server['cwd'] === 'string' ? server['cwd'] : null,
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
                timeoutMs: 10000,
            });
            return new ConnectorMcpCheckStdio(workspace, start.processId);
        } catch (error: unknown) {
            await workspace[Symbol.asyncDispose]();
            throw error;
        }
    }

    public async send(message: HostJsonObject, signal: AbortSignal): Promise<unknown> {
        await this.workspace.input(
            this.processId,
            Buffer.from(JSON.stringify(message) + '\n'),
            false,
        );
        const id: HostJsonValue | undefined = message['id'];
        if (id === undefined) {
            return undefined;
        }
        for (;;) {
            signal.throwIfAborted();
            const output: HostProcessSnapshot = await this.workspace.output(
                this.processId,
                this.#stdout,
                this.#stderr,
                16384,
            );
            this.#stdout = output.stdout.nextOffset;
            this.#stderr = output.stderr.nextOffset;
            if (
                output.stdout.truncated ||
                this.#pending.length + output.stdout.bytes.length > HostMcpProtocol.maximumBytes
            ) {
                throw new Error('The MCP response exceeds the diagnostic size limit.');
            }
            this.#pending = Buffer.concat([this.#pending, output.stdout.bytes]);
            let newline: number = this.#pending.indexOf(10);
            while (newline !== -1) {
                const line: string = new TextDecoder('utf-8', { fatal: true }).decode(
                    this.#pending.subarray(0, newline),
                );
                this.#pending = this.#pending.subarray(newline + 1);
                if (line.trim() !== '') {
                    const response: unknown = JSON.parse(line);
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

    public async [Symbol.asyncDispose](): Promise<void> {
        await this.workspace[Symbol.asyncDispose]();
    }

    static #text(value: HostJsonValue): string {
        if (typeof value !== 'string') {
            throw new Error('The MCP command, arguments and variables must be strings.');
        }
        return value;
    }

    static #array(value: HostJsonValue | undefined): value is readonly HostJsonValue[] {
        return Array.isArray(value);
    }
}
