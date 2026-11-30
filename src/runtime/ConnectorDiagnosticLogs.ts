// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { open, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
    ConnectorHostLogLimits,
    ConnectorHostLogs,
    ConnectorHostLogSource,
    type ConnectorHostLogLine,
    type ConnectorHostLogRequest,
    type ConnectorHostLogsResult,
    type ConnectorHostLogSourceState,
    type ConnectorHostRedactedText,
} from 'nerva-connector-protocol/protocol/ConnectorHostLogs.js';
import { ConnectorConnectionLog } from './ConnectorConnectionLog.js';

/** The standard error an MCP server process this connector started has retained. */
export interface ConnectorDiagnosticMcpOutput {
    /** The saved `/mcp` name, or the program's file name. */
    readonly server: string;
    readonly stderr: Buffer;
}

/** One unredacted line read from a source, before filtering. */
interface ConnectorDiagnosticEntry {
    readonly source: ConnectorHostLogSource;
    readonly time: string | null;
    readonly server?: string;
    readonly text: string;
    readonly failure: boolean;
    readonly jobId: string | null;
    /** Its time, or that of the closest earlier timed line of the same source, for a stable merge. */
    readonly orderMs: number;
}

/** Everything one source yielded. */
interface ConnectorDiagnosticSource {
    readonly state: ConnectorHostLogSourceState;
    readonly entries: readonly ConnectorDiagnosticEntry[];
    readonly truncated: boolean;
}

/**
 * Answers `connector_logs`: the newest lines of the connector's own diagnostic logs, redacted on this computer.
 *
 * @remarks
 * Sources are the connection log, the updater log, the Windows launcher's supervisor log and the retained standard
 * error of MCP servers this connector started. Each file is read from its end, at most
 * {@link ConnectorHostLogLimits.fileBytes} of it and of its single rotated predecessor, so a request never reads a
 * whole log. Lines are filtered, then the newest are kept, then every kept line is cleaned and redacted, so nothing
 * that is not returned is ever processed further.
 */
export class ConnectorDiagnosticLogs {
    static readonly #isoTime: RegExp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;
    static readonly #failureWords: RegExp =
        /fail|error|denied|refus|reject|stall|interrupt|expired|unavailable|could ?n[o']t|exception|timed? ?out/iu;
    static readonly #mcpLinesPerServer: number = 40;

    /**
     * @param directory - The folder holding the connector's logs
     * @param platform - Whether to read the Windows launcher's supervisor log
     */
    public constructor(
        public readonly directory: string = dirname(ConnectorConnectionLog.location()),
        public readonly platform: NodeJS.Platform = process.platform,
    ) {}

    /**
     * Reads, filters, bounds and redacts the requested lines.
     *
     * @param filter - The validated request
     * @param mcp - Retained standard error of MCP servers this connector started, empty when none
     * @param secrets - Literal values known to be secret on this computer, such as saved MCP environment values
     */
    public async read(
        filter: ConnectorHostLogRequest,
        mcp: readonly ConnectorDiagnosticMcpOutput[],
        secrets: readonly string[],
    ): Promise<ConnectorHostLogsResult> {
        const sources: ConnectorDiagnosticSource[] = [
            await this.#jsonLog(ConnectorHostLogSource.Connection, 'connection.log'),
            await this.#jsonLog(ConnectorHostLogSource.Updater, 'updater.log'),
        ];
        if (this.platform === 'win32') {
            sources.push(await this.#supervisorLog());
        }
        const logged: ConnectorDiagnosticEntry[] = sources
            .flatMap((source: ConnectorDiagnosticSource): readonly ConnectorDiagnosticEntry[] =>
                source.entries.filter((entry: ConnectorDiagnosticEntry): boolean =>
                    ConnectorDiagnosticLogs.#matches(entry, filter),
                ),
            )
            .sort(
                (left: ConnectorDiagnosticEntry, right: ConnectorDiagnosticEntry): number =>
                    left.orderMs - right.orderMs,
            );
        const servers: readonly ConnectorDiagnosticEntry[][] =
            filter.jobId === null
                ? mcp
                      .slice(0, ConnectorHostLogLimits.servers)
                      .map((output: ConnectorDiagnosticMcpOutput): ConnectorDiagnosticEntry[] =>
                          ConnectorDiagnosticLogs.#stderr(output),
                      )
                : [];
        const mcpShare: number = Math.min(
            servers.reduce(
                (sum: number, lines: readonly ConnectorDiagnosticEntry[]): number =>
                    sum + lines.length,
                0,
            ),
            Math.floor(filter.maximumLines / 2),
        );
        const keptLogged: readonly ConnectorDiagnosticEntry[] = logged.slice(
            Math.max(0, logged.length - (filter.maximumLines - mcpShare)),
        );
        const keptMcp: ConnectorDiagnosticEntry[] = [];
        let mcpTruncated: boolean = false;
        for (const lines of servers) {
            const room: number = mcpShare - keptMcp.length;
            if (lines.length > room) {
                mcpTruncated = true;
            }
            keptMcp.push(...lines.slice(Math.max(0, lines.length - room)));
        }
        let redactions: number = 0;
        const lines: ConnectorHostLogLine[] = [...keptLogged, ...keptMcp].map(
            (entry: ConnectorDiagnosticEntry): ConnectorHostLogLine => {
                const redacted: ConnectorHostRedactedText = ConnectorHostLogs.redact(
                    entry.text,
                    secrets,
                );
                redactions += redacted.redactions;
                return {
                    source: entry.source,
                    time: entry.time,
                    ...(entry.server === undefined ? {} : { server: entry.server }),
                    text: ConnectorHostLogs.line(redacted.text),
                };
            },
        );
        return ConnectorHostLogs.result({
            lines,
            truncated:
                keptLogged.length < logged.length ||
                mcpTruncated ||
                sources.some((source: ConnectorDiagnosticSource): boolean => source.truncated),
            redactions,
            sources: [
                ...sources.map(
                    (source: ConnectorDiagnosticSource): ConnectorHostLogSourceState =>
                        source.state,
                ),
                { source: ConnectorHostLogSource.McpStderr, available: mcp.length > 0 },
            ],
        });
    }

    async #jsonLog(
        source: ConnectorHostLogSource,
        name: string,
    ): Promise<ConnectorDiagnosticSource> {
        const text: ConnectorDiagnosticText = await this.#tail(name);
        let orderMs: number = 0;
        return {
            state: { source, available: text.available },
            truncated: text.truncated,
            entries: text.lines.map((line: string): ConnectorDiagnosticEntry => {
                let record: Readonly<Record<string, unknown>> = {};
                try {
                    const parsed: unknown = JSON.parse(line);
                    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        record = parsed as Readonly<Record<string, unknown>>;
                    }
                } catch {
                    /** A line cut by rotation or an older format is still returned as text, untimed. */
                    record = {};
                }
                const raw: unknown = record['time'];
                const event: unknown = record['event'];
                const jobId: unknown = record['jobId'];
                const time: string | null =
                    typeof raw === 'string' && ConnectorDiagnosticLogs.#isoTime.test(raw)
                        ? raw
                        : null;
                orderMs = time === null ? orderMs : Date.parse(time);
                return {
                    source,
                    time,
                    orderMs,
                    text: line,
                    failure:
                        (typeof event === 'string' &&
                            ConnectorDiagnosticLogs.#failureWords.test(event)) ||
                        record['errorCode'] !== undefined ||
                        record['nativeReason'] !== undefined,
                    jobId: typeof jobId === 'string' ? jobId : null,
                };
            }),
        };
    }

    async #supervisorLog(): Promise<ConnectorDiagnosticSource> {
        const text: ConnectorDiagnosticText = await this.#tail('supervisor.log');
        let orderMs: number = 0;
        return {
            state: { source: ConnectorHostLogSource.Supervisor, available: text.available },
            truncated: text.truncated,
            entries: text.lines.map((line: string): ConnectorDiagnosticEntry => {
                const space: number = line.indexOf(' ');
                const stamp: string = space < 0 ? '' : line.slice(0, space);
                const timed: boolean = ConnectorDiagnosticLogs.#isoTime.test(stamp);
                const message: string = timed ? line.slice(space + 1) : line;
                orderMs = timed ? Date.parse(stamp) : orderMs;
                return {
                    source: ConnectorHostLogSource.Supervisor,
                    time: timed ? stamp : null,
                    orderMs,
                    text: message,
                    failure: ConnectorDiagnosticLogs.#failureWords.test(message),
                    jobId: null,
                };
            }),
        };
    }

    /** The last lines of a log and of its rotated predecessor, oldest first. */
    async #tail(name: string): Promise<ConnectorDiagnosticText> {
        const previous: ConnectorDiagnosticText = await this.#file(
            join(this.directory, name + '.1'),
        );
        const current: ConnectorDiagnosticText = await this.#file(join(this.directory, name));
        return {
            available: current.available || previous.available,
            truncated: previous.truncated || (current.truncated && previous.available),
            lines: [...previous.lines, ...current.lines],
        };
    }

    async #file(path: string): Promise<ConnectorDiagnosticText> {
        let handle: FileHandle | null = null;
        try {
            handle = await open(path, 'r');
            const size: number = (await handle.stat()).size;
            const length: number = Math.min(size, ConnectorHostLogLimits.fileBytes);
            const bytes: Buffer = Buffer.alloc(length);
            const { bytesRead }: { bytesRead: number } = await handle.read(
                bytes,
                0,
                length,
                size - length,
            );
            const lines: string[] = bytes.subarray(0, bytesRead).toString('utf8').split(/\r?\n/u);
            if (size > length) {
                lines.shift();
            }
            return {
                available: true,
                truncated: size > length,
                lines: lines.filter((line: string): boolean => line.trim() !== ''),
            };
        } catch {
            /** A missing or unreadable log is reported as unavailable rather than failing the other sources. */
            return { available: false, truncated: false, lines: [] };
        } finally {
            await handle?.close().catch((): void => undefined);
        }
    }

    static #stderr(output: ConnectorDiagnosticMcpOutput): ConnectorDiagnosticEntry[] {
        const lines: readonly string[] = output.stderr
            .toString('utf8')
            .split(/\r?\n/u)
            .filter((line: string): boolean => line.trim() !== '');
        return lines
            .slice(Math.max(0, lines.length - ConnectorDiagnosticLogs.#mcpLinesPerServer))
            .map((text: string): ConnectorDiagnosticEntry => ({
                source: ConnectorHostLogSource.McpStderr,
                time: null,
                server: output.server,
                text,
                failure: true,
                jobId: null,
                orderMs: 0,
            }));
    }

    static #matches(entry: ConnectorDiagnosticEntry, filter: ConnectorHostLogRequest): boolean {
        if (filter.jobId !== null) {
            return entry.jobId === filter.jobId;
        }
        if (filter.failuresOnly && !entry.failure) {
            return false;
        }
        return (
            filter.sinceMs === null ||
            (entry.time !== null && BigInt(Date.parse(entry.time)) >= filter.sinceMs)
        );
    }
}

/** The text lines one log file yielded. */
interface ConnectorDiagnosticText {
    readonly available: boolean;
    readonly truncated: boolean;
    readonly lines: readonly string[];
}
