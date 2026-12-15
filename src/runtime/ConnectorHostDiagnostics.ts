// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash } from 'node:crypto';
import {
    ConnectorHostErrorCode,
    ConnectorHostPlatform,
    ConnectorHostTool,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { ConnectorHostCodec } from 'nerva-connector-protocol/protocol/ConnectorHostCodec.js';
import {
    ConnectorHostLogLimits,
    ConnectorHostLogs,
    type ConnectorHostLogRequest,
} from 'nerva-connector-protocol/protocol/ConnectorHostLogs.js';
import {
    McpStdioLaunch,
    type McpStdioFields,
    type McpStdioResolvedLaunch,
} from 'nerva-connector-protocol/protocol/McpStdioLaunch.js';
import type { McpServerSummary } from 'nerva-connector-protocol/system/McpServerSummary.js';
import { HostOperationError } from '../host/HostOperationError.js';
import type { HostJsonObject, HostJsonValue } from '../host/HostMcpProtocol.js';
import type { HostWorkspace } from '../host/HostWorkspace.js';
import type { HostProcessOutput } from '../host/HostWorkspaceTypes.js';
import {
    ConnectorDiagnosticLogs,
    type ConnectorDiagnosticMcpOutput,
} from './ConnectorDiagnosticLogs.js';
import {
    ConnectorMcpCatalogFacts,
    type ConnectorMcpCatalogView,
    type ConnectorMcpSavedLaunch,
} from './ConnectorMcpCatalogFacts.js';

/** How a retained process was started, which decides whether it is an MCP server. */
const ConnectorStartedKind = {
    /** A saved stdio server launched through the device envelope; the connector resolved its program. */
    Envelope: 'envelope',
    /** The connector's own HTTP or WebSocket bridge to a network MCP server. */
    Bridge: 'bridge',
    /** Any other program, which is an MCP server only when it is a resolved saved stdio launch. */
    Plain: 'plain',
} as const;

/** Allowed values derive from the runtime mapping. */
type ConnectorStartedKind = (typeof ConnectorStartedKind)[keyof typeof ConnectorStartedKind];

/** What is remembered of one retained process: a digest of its launch, never the launch itself. */
interface ConnectorStartedProcess {
    readonly kind: ConnectorStartedKind;
    /** SHA-256 of the program and arguments, unresolved for an envelope and as started otherwise. */
    readonly launch: string;
    /** The working directory a plain start named, against which saved launches are resolved. */
    readonly directory: string | null;
    /** The bridge's own name; an envelope or plain start is named from the saved catalog. */
    readonly label: string | null;
}

/**
 * Owns what the connector can say about itself: its own logs and the saved `/mcp` servers it reports.
 *
 * @remarks
 * Every successful `process_start` is remembered by a digest of its program and arguments, at most
 * {@link ConnectorHostLogLimits.servers} of them, and a released process is forgotten. Which of them are MCP servers
 * is decided only when logs are requested, by matching the saved catalog, so an ordinary start pays no extra work.
 */
export class ConnectorHostDiagnostics {
    static readonly #stderrBytes: number = 16384;
    static readonly #bridgePrefix: string = 'nerva-connector:mcp-';
    readonly #started: Map<string, ConnectorStartedProcess> = new Map();

    /**
     * @param directory - The default task directory of the signed local approval, which holds the saved catalog
     * @param logs - Reads the connector's own log files
     * @param platform - The native path syntax saved launches resolve with
     */
    public constructor(
        public readonly directory: string,
        public readonly logs: ConnectorDiagnosticLogs = new ConnectorDiagnosticLogs(),
        public readonly platform: ConnectorHostPlatform = process.platform === 'win32'
            ? ConnectorHostPlatform.Windows
            : process.platform === 'darwin'
              ? ConnectorHostPlatform.MacOs
              : ConnectorHostPlatform.Linux,
    ) {}

    /**
     * Answers one log request: `computer_info` arguments carrying {@link ConnectorHostLogs.field}.
     *
     * @param argumentsValue - The request's arguments
     * @param workspace - The host workspace that retains started processes
     * @param tools - The tools of the signed approval the request runs under
     * @returns The result JSON
     * @throws {HostOperationError} `admission-denied` without an approved `file_read`, `invalid-request` for malformed filters
     */
    public async read(
        argumentsValue: HostJsonObject,
        workspace: HostWorkspace,
        tools: readonly ConnectorHostTool[],
    ): Promise<string> {
        if (!ConnectorHostLogs.permitted(tools)) {
            throw new HostOperationError(
                ConnectorHostErrorCode.AdmissionDenied,
                'Reading the connector log needs file reading in the full computer approval on this computer.',
                true,
            );
        }
        let request: ConnectorHostLogRequest;
        try {
            request = ConnectorHostLogs.request(argumentsValue);
        } catch (caught: unknown) {
            throw new HostOperationError(
                ConnectorHostErrorCode.InvalidRequest,
                caught instanceof Error ? caught.message : 'Invalid connector log request',
                true,
                { cause: caught },
            );
        }
        const catalog: ConnectorMcpCatalogView = await this.#catalog();
        const outputs: ConnectorDiagnosticMcpOutput[] = [];
        for (const [processId, started] of [...this.#started]) {
            const server: string | null = this.#server(started, catalog.launches);
            if (server === null) {
                continue;
            }
            const stderr: Buffer | null = await this.#stderr(workspace, processId);
            if (stderr !== null && stderr.length > 0) {
                outputs.push({ server, stderr });
            }
        }
        return ConnectorHostCodec.encode(await this.logs.read(request, outputs, catalog.secrets));
    }

    /**
     * The servers saved in `/mcp`, for the inventory report.
     *
     * @returns Their summaries, or null when the catalog cannot be read now
     */
    public async mcpServers(): Promise<readonly McpServerSummary[] | null> {
        try {
            return (await ConnectorMcpCatalogFacts.read(this.directory)).summaries;
        } catch {
            /** An unreadable catalog leaves the field out of this report instead of claiming no servers. */
            return null;
        }
    }

    /** Match live retained launches only. A saved definition does not establish a connection. */
    public async runningServers(workspace: HostWorkspace): Promise<readonly string[]> {
        if (!this.#started.size) {
            return [];
        }
        const catalog: ConnectorMcpCatalogView = await ConnectorMcpCatalogFacts.read(
            this.directory,
        );
        const names: Set<string> = new Set();
        for (const [id, started] of this.#started) {
            if (!workspace.running(id)) {
                continue;
            }
            const name: string | null = this.#server(started, catalog.launches);
            if (
                name !== null &&
                catalog.summaries.some((entry: McpServerSummary): boolean => entry.name === name)
            ) {
                names.add(name);
            }
        }
        return [...names];
    }

    /**
     * Notes a successful operation that started or released a retained process.
     *
     * @param tool - The operation
     * @param argumentsValue - Its arguments
     * @param resultJson - Its result
     */
    public observe(
        tool: ConnectorHostTool,
        argumentsValue: HostJsonObject,
        resultJson: string,
    ): void {
        if (tool === ConnectorHostTool.ProcessRelease) {
            const processId: HostJsonValue | undefined = argumentsValue['processId'];
            if (typeof processId === 'string') {
                this.#started.delete(processId);
            }
            return;
        }
        if (tool !== ConnectorHostTool.ProcessStart) {
            return;
        }
        try {
            const started: unknown = JSON.parse(resultJson);
            const processId: unknown =
                started !== null && typeof started === 'object' && !Array.isArray(started)
                    ? Reflect.get(started, 'processId')
                    : undefined;
            const value: ConnectorStartedProcess | null = this.#describe(argumentsValue);
            if (typeof processId !== 'string' || value === null) {
                return;
            }
            if (this.#started.size >= ConnectorHostLogLimits.servers) {
                const oldest: string | undefined = this.#started.keys().next().value;
                if (oldest !== undefined) {
                    this.#started.delete(oldest);
                }
            }
            this.#started.set(processId, value);
        } catch {
            /** Remembering a start only names its standard error later; the operation's own result is final. */
            return;
        }
    }

    #describe(argumentsValue: HostJsonObject): ConnectorStartedProcess | null {
        const executable: HostJsonValue | undefined = argumentsValue['executable'];
        if (typeof executable !== 'string') {
            return null;
        }
        const args: readonly string[] = ConnectorHostDiagnostics.#texts(
            argumentsValue['arguments'],
        );
        if (executable === McpStdioLaunch.deviceExecutable) {
            const fields: McpStdioFields<string | null> = McpStdioLaunch.readDeviceEnvelope({
                command: executable,
                args,
                env: Object.fromEntries(
                    Object.entries(ConnectorHostDiagnostics.#map(argumentsValue['environment'])),
                ),
                cwd: this.directory,
            }).fields;
            return {
                kind: ConnectorStartedKind.Envelope,
                launch: ConnectorHostDiagnostics.#digest(fields.command, fields.args),
                directory: null,
                label: null,
            };
        }
        if (executable.startsWith(ConnectorHostDiagnostics.#bridgePrefix)) {
            return {
                kind: ConnectorStartedKind.Bridge,
                launch: '',
                directory: null,
                label: executable.slice('nerva-connector:'.length),
            };
        }
        const directory: HostJsonValue | undefined = argumentsValue['directory'];
        return {
            kind: ConnectorStartedKind.Plain,
            launch: ConnectorHostDiagnostics.#digest(executable, args),
            directory: typeof directory === 'string' ? directory : null,
            label: null,
        };
    }

    /** The saved name, or a bridge's own name, of an MCP server process; null for any other program. */
    #server(
        started: ConnectorStartedProcess,
        launches: readonly ConnectorMcpSavedLaunch[],
    ): string | null {
        if (started.label !== null) {
            return started.label;
        }
        const names: string[] = [];
        for (const launch of launches) {
            const digest: string | null =
                started.kind === ConnectorStartedKind.Envelope
                    ? ConnectorHostDiagnostics.#digest(launch.command, launch.args)
                    : this.#resolved(launch, started.directory ?? this.directory);
            if (digest === started.launch) {
                names.push(launch.name);
            }
        }
        return names.length === 1 ? (names[0] ?? null) : null;
    }

    /** A saved launch as Nexa resolves one that needs nothing from this device, or null when it does. */
    #resolved(launch: ConnectorMcpSavedLaunch, directory: string): string | null {
        const fields: McpStdioFields<string | null> = {
            command: launch.command,
            args: launch.args,
            env: {},
            cwd: null,
        };
        if (McpStdioLaunch.needsDeviceEnvironment(fields)) {
            return null;
        }
        try {
            const resolved: McpStdioResolvedLaunch = McpStdioLaunch.resolve(fields, {
                directory,
                platform: this.platform,
            });
            return ConnectorHostDiagnostics.#digest(resolved.command, resolved.args);
        } catch {
            /** A saved launch that does not resolve cannot be the program that was started. */
            return null;
        }
    }

    async #catalog(): Promise<ConnectorMcpCatalogView> {
        try {
            return await ConnectorMcpCatalogFacts.read(this.directory);
        } catch {
            /** Without a readable catalog, pattern redaction still applies and only bridges are named. */
            return ConnectorMcpCatalogFacts.empty;
        }
    }

    /** The last retained standard error of one process, or null once it was released. */
    async #stderr(workspace: HostWorkspace, processId: string): Promise<Buffer | null> {
        try {
            const end: HostProcessOutput = (await workspace.output(processId, 0n, 0n, 1)).stderr;
            const window: bigint = BigInt(ConnectorHostDiagnostics.#stderrBytes);
            const start: bigint = end.endOffset > window ? end.endOffset - window : 0n;
            const tail: HostProcessOutput = (
                await workspace.output(processId, 0n, start, ConnectorHostDiagnostics.#stderrBytes)
            ).stderr;
            const newline: number = tail.offset > 0n ? tail.bytes.indexOf(0x0a) : -1;
            return newline < 0 ? tail.bytes : tail.bytes.subarray(newline + 1);
        } catch {
            /** A released or vanished process has no standard error left to return. */
            this.#started.delete(processId);
            return null;
        }
    }

    static #digest(command: string, args: readonly string[]): string {
        return createHash('sha256')
            .update(JSON.stringify([command, args]))
            .digest('hex');
    }

    static #texts(value: HostJsonValue | undefined): readonly string[] {
        return Array.isArray(value)
            ? value.filter((entry: HostJsonValue): entry is string => typeof entry === 'string')
            : [];
    }

    static #map(value: HostJsonValue | undefined): Readonly<Record<string, string>> {
        if (
            value === null ||
            value === undefined ||
            typeof value !== 'object' ||
            Array.isArray(value)
        ) {
            return {};
        }
        return Object.fromEntries(
            Object.entries(value).filter(
                (entry: [string, HostJsonValue]): entry is [string, string] =>
                    typeof entry[1] === 'string',
            ),
        );
    }
}
