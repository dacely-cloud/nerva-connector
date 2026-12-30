// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    ConnectorHostErrorCode,
    ConnectorHostLimits,
    ConnectorHostTool,
    type ConnectorHostInspectedFile,
    type ConnectorHostPathBatch,
    type ConnectorHostPathResult,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import {
    ConnectorHostArgumentContracts,
    type ConnectorHostArgumentBounds,
} from 'nerva-connector-protocol/protocol/ConnectorHostArgumentContract.js';
import {
    ConnectorHostByteEncoding,
    ConnectorHostHttpMethod,
    ConnectorHostKeyAction,
    ConnectorHostPointerAction,
    ConnectorHostPointerButton,
    ConnectorHostShell,
    ConnectorHostWriteMode,
} from 'nerva-connector-protocol/protocol/ConnectorHostArgumentChoices.js';
import type { ConnectorHostArguments } from 'nerva-connector-protocol/protocol/ConnectorHostArguments.js';
import {
    ConnectorHostArgumentValidation,
    type ConnectorHostArgumentCheck,
} from 'nerva-connector-protocol/protocol/ConnectorHostArgumentValidation.js';
import { SystemInfo } from '../system/SystemInfo.js';
import { HostFileSnapshotCodec } from './HostFileSnapshotCodec.js';
import { HostFolderDenied } from './HostFolderDenied.js';
import { HostWorkspace } from './HostWorkspace.js';
import { HostWorkspaceValidation } from './HostWorkspaceValidation.js';
import { HostMcpWorkspaceCatalog } from './HostMcpWorkspaceCatalog.js';
import { HostDesktopCoordinates } from './HostDesktopCoordinates.js';
import { HostDesktopWindowSelection } from './HostDesktopWindowSelection.js';
import type { HostHttpRead } from './HostHttpTypes.js';
import type { HostTerminalRequest, HostTerminalSnapshot } from './HostTerminalTypes.js';
import { HostOperationError } from './HostOperationError.js';
import {
    HostDesktopLimits,
    type HostDesktopPointerRequest,
    type HostDesktopKeyRequest,
    type HostDesktopTextField,
} from './HostDesktopTypes.js';
import {
    HostFileKind,
    HostWorkspaceLimits,
    type HostDirectoryPage,
    type HostFileMetadata,
    type HostFileRead,
    type HostFileSnapshot,
    type HostProcessRequest,
    type HostProcessSnapshot,
    type HostProcessOutput,
} from './HostWorkspaceTypes.js';
import type { HostJsonObject, HostMcpTool, HostMcpTools } from './HostMcpProtocol.js';
import type { HostMcpWorkspaceBounds } from './HostMcpWorkspaceBounds.js';
import type { HostReadObservationStart } from './HostReadObservationStart.js';

/** File offsets stay exact until the shared serializer encodes them as decimal strings. */
interface HostEncodedRead extends Omit<HostFileRead, 'bytes'> {
    readonly encoding: ConnectorHostByteEncoding;
    readonly data: string;
}

/** One file has its own followed stat and optional descriptor-checked contents. */
type InspectedFile = ConnectorHostInspectedFile<HostFileMetadata, HostEncodedRead>;

/**
 * Full-computer tools exposed to an explicitly authorized MCP stdio session.
 *
 * @remarks
 * Every call's arguments are checked against the tool's argument contract from nerva-connector-protocol before any
 * host operation is invoked, and a violation is a definitive invalid request naming the field. Remote clients check
 * the same contracts before submitting, but this check never relies on that.
 */
export class HostMcpWorkspaceTools implements HostMcpTools {
    /** Metadata is stable for the entire session; runtime authorization is checked on every operation. */
    public readonly tools: readonly HostMcpTool[];
    readonly #bounds: HostMcpWorkspaceBounds;
    readonly #argumentBounds: ConnectorHostArgumentBounds;
    readonly #snapshotBounds: ConnectorHostArgumentBounds;

    /** The caller retains ownership of the host runtime and abort authority. */
    public constructor(
        public readonly workspace: HostWorkspace,
        public readonly signal: AbortSignal,
        bounds: HostMcpWorkspaceBounds = {
            maximumChunkBytes: 1048576,
            defaultChunkBytes: 65536,
            maximumDirectoryEntries: 1000,
        },
        terminalSupported: boolean = false,
    ) {
        if (
            !Number.isSafeInteger(bounds.maximumChunkBytes) ||
            bounds.maximumChunkBytes < 1 ||
            bounds.maximumChunkBytes > 1048576 ||
            !Number.isSafeInteger(bounds.defaultChunkBytes) ||
            bounds.defaultChunkBytes < 1 ||
            bounds.defaultChunkBytes > bounds.maximumChunkBytes ||
            (bounds.waitedOutputChunkBytes !== undefined &&
                (!Number.isSafeInteger(bounds.waitedOutputChunkBytes) ||
                    bounds.waitedOutputChunkBytes < bounds.defaultChunkBytes ||
                    bounds.waitedOutputChunkBytes > HostWorkspaceLimits.chunkBytes)) ||
            (bounds.maximumOutputBytes !== undefined &&
                (!Number.isSafeInteger(bounds.maximumOutputBytes) ||
                    bounds.maximumOutputBytes < bounds.maximumChunkBytes ||
                    bounds.maximumOutputBytes > HostWorkspaceLimits.chunkBytes)) ||
            (bounds.maximumSnapshotBytes !== undefined &&
                (bounds.compactEncodedBytes !== true ||
                    !Number.isSafeInteger(bounds.maximumSnapshotBytes) ||
                    bounds.maximumSnapshotBytes < bounds.maximumChunkBytes ||
                    bounds.maximumSnapshotBytes > ConnectorHostLimits.resultBytes / 2)) ||
            !Number.isSafeInteger(bounds.maximumDirectoryEntries) ||
            bounds.maximumDirectoryEntries < 1 ||
            bounds.maximumDirectoryEntries > 1000
        ) {
            throw new Error('Invalid host tool transport bounds');
        }
        this.#bounds = Object.freeze({ ...bounds });
        this.#argumentBounds = Object.freeze(HostMcpWorkspaceCatalog.argumentBounds(bounds));
        this.#snapshotBounds =
            bounds.maximumSnapshotBytes === undefined
                ? this.#argumentBounds
                : Object.freeze({
                      ...this.#argumentBounds,
                      chunkBytes: bounds.maximumSnapshotBytes,
                  });
        this.tools = HostMcpWorkspaceCatalog.tools(bounds).filter(
            (tool: HostMcpTool): boolean => terminalSupported || !tool.name.startsWith('terminal_'),
        );
    }

    /** Validate each external tool shape before invoking the typed host operation. */
    public async call(
        name: string,
        argumentsValue: HostJsonObject,
        observation?: HostReadObservationStart,
        operationSignal?: AbortSignal,
    ): Promise<string> {
        const signal: AbortSignal =
            operationSignal === undefined
                ? this.signal
                : AbortSignal.any([this.signal, operationSignal]);
        signal.throwIfAborted();
        if (
            observation !== undefined &&
            name !== ConnectorHostTool.ProcessStart &&
            name !== ConnectorHostTool.TerminalStart
        ) {
            throw new HostOperationError(
                ConnectorHostErrorCode.InvalidRequest,
                'Native observation reservation requires an exact start',
                true,
            );
        }
        const known: ConnectorHostTool | undefined = Object.values(ConnectorHostTool).find(
            (tool: ConnectorHostTool): boolean => tool === name,
        );
        if (
            known === undefined ||
            !this.tools.some((tool: HostMcpTool): boolean => tool.name === known)
        ) {
            if (known !== undefined && known.startsWith('terminal_')) {
                throw new HostOperationError(
                    ConnectorHostErrorCode.Unsupported,
                    'Native host terminal support is unavailable',
                    true,
                );
            }
            throw this.#unsupported();
        }
        const check: ConnectorHostArgumentCheck = ConnectorHostArgumentValidation.check(
            known,
            argumentsValue,
            known === ConnectorHostTool.FileRead && Object.hasOwn(argumentsValue, 'snapshot')
                ? this.#snapshotBounds
                : this.#argumentBounds,
        );
        if (!check.valid) {
            throw new HostOperationError(
                ConnectorHostErrorCode.InvalidRequest,
                check.message,
                true,
            );
        }
        return await this.#dispatch(known, check.arguments, observation, signal);
    }

    /**
     * Run one validated call on the host workspace.
     *
     * @remarks
     * The workspace is read once into `host`: the communication artifact has a fixed byte budget that deployed
     * connectors enforce on updates, and the repeated member access cost 0.4 KiB of it.
     */
    async #dispatch(
        tool: ConnectorHostTool,
        args: ConnectorHostArguments,
        observation: HostReadObservationStart | undefined,
        signal: AbortSignal,
    ): Promise<string> {
        const host: HostWorkspace = this.workspace;
        switch (tool) {
            case ConnectorHostTool.NetworkResolve:
                return this.#serialize({
                    addresses: await host.resolveNetwork(args.text('hostname'), signal),
                });
            case ConnectorHostTool.HttpOpen:
                return this.#serialize(
                    await host.openHttp(
                        {
                            url: args.text('url'),
                            address: args.text('address'),
                            method: args.choice('method', ConnectorHostHttpMethod),
                            headers: args.map('headers'),
                            maximumBytes: args.decimal('maximumBytes'),
                            timeoutMs: args.integer('timeoutMs'),
                            idleTimeoutMs: args.integer('idleTimeoutMs'),
                        },
                        signal,
                    ),
                );
            case ConnectorHostTool.HttpRead: {
                const read: HostHttpRead = await host.readHttp(
                    args.text('transferId'),
                    args.decimal('offset'),
                    args.integer('maximumBytes'),
                );
                return this.#serialize({
                    transferId: read.transferId,
                    offset: read.offset.toString(),
                    nextOffset: read.nextOffset.toString(),
                    data: Buffer.from(read.bytes).toString('base64'),
                    encoding: 'base64',
                    state: read.state,
                    failure: read.failure,
                });
            }
            case ConnectorHostTool.HttpClose: {
                const transferId: string = args.text('transferId');
                await host.closeHttp(transferId);
                return this.#serialize({ transferId, closed: true });
            }
            case ConnectorHostTool.EnvironmentInspect:
                return this.#serialize(
                    await host.inspectEnvironment(
                        { programs: args.list('programs'), variables: args.list('variables') },
                        signal,
                    ),
                );
            case ConnectorHostTool.DesktopInfo:
                return this.#serialize(
                    args.has('windows')
                        ? await host.desktopWindows(signal)
                        : await host.desktopInfo(signal),
                );
            case ConnectorHostTool.ApplicationOpen:
                return this.#serialize(
                    await host.openApplication(
                        args.text('name'),
                        args.optionalText('url', undefined),
                        args.optionalText('workspaceFile', undefined),
                        signal,
                    ),
                );
            case ConnectorHostTool.DesktopSnapshot:
                return this.#serialize(
                    await host.desktopSnapshot(signal, HostDesktopWindowSelection.read(args)),
                );
            case ConnectorHostTool.DesktopScreenshot:
                return this.#serialize(
                    await host.desktopScreenshot(
                        args.text('path'),
                        args.choice('mode', [
                            ConnectorHostWriteMode.Create,
                            ConnectorHostWriteMode.Replace,
                        ]),
                        args.optionalInteger('maximumWidth', HostDesktopLimits.dimension),
                        args.optionalInteger('maximumHeight', HostDesktopLimits.dimension),
                        signal,
                        HostDesktopWindowSelection.read(args),
                    ),
                );
            case ConnectorHostTool.DesktopPointer: {
                const action: ConnectorHostPointerAction = args.choice(
                    'action',
                    ConnectorHostPointerAction,
                );
                const request: HostDesktopPointerRequest = {
                    x: args.integer('x'),
                    y: args.integer('y'),
                    action,
                    button:
                        !args.present('button') && action !== ConnectorHostPointerAction.Move
                            ? ConnectorHostPointerButton.Left
                            : args.optionalChoice('button', ConnectorHostPointerButton, null),
                };
                const image: ConnectorHostArguments | null = args.optionalRecord('image');
                await host.desktopPointer(
                    request,
                    image === null ? null : HostDesktopCoordinates.read(image),
                    signal,
                );
                return '{"sent":true}';
            }
            case ConnectorHostTool.DesktopKey: {
                const target: string | undefined = args.optionalText('target', undefined);
                const request: HostDesktopKeyRequest = {
                    key: args.text('key'),
                    action: args.choice('action', ConnectorHostKeyAction),
                    ...(target === undefined ? {} : { target }),
                };
                await host.desktopKey(request, signal);
                return '{"sent":true}';
            }
            case ConnectorHostTool.DesktopText: {
                const field: HostDesktopTextField | undefined = args.has('field')
                    ? { field: args.text('field'), replace: true }
                    : undefined;
                await host.desktopText(
                    args.text('text'),
                    args.optionalText('target', undefined),
                    field,
                    signal,
                );
                return field === undefined
                    ? '{"sent":true}'
                    : '{"sent":true,"replaced":true,"verified":true}';
            }
            case ConnectorHostTool.ComputerInfo:
                return this.#serialize(await SystemInfo.read(signal));
            case ConnectorHostTool.FileRead: {
                const pinned: ConnectorHostArguments | null = args.optionalRecord('snapshot');
                const snapshot: HostFileSnapshot | undefined =
                    pinned === null ? undefined : HostFileSnapshotCodec.decode(pinned);
                const additional: readonly string[] = args.list('additionalPaths');
                const inspect: boolean = args.optionalBoolean('inspectAndRead', false);
                const offset: bigint = args.optionalDecimal('offset', 0n);
                if (additional.length !== 0) {
                    HostWorkspaceValidation.offset(offset);
                }
                const maximum: number = args.optionalInteger(
                    'maximumBytes',
                    Math.min(
                        this.#bounds.defaultChunkBytes,
                        ConnectorHostArgumentContracts.fileReadLimit(
                            this.#argumentBounds,
                            additional.length + 1,
                        ),
                    ),
                );
                return this.#paths(
                    args.text('path'),
                    additional,
                    signal,
                    async (path: string): Promise<HostEncodedRead | InspectedFile> => {
                        const metadata: HostFileMetadata | undefined = inspect
                            ? await host.stat(path, true, signal)
                            : undefined;
                        signal.throwIfAborted();
                        if (
                            metadata &&
                            (metadata.kind !== HostFileKind.File || metadata.size > BigInt(maximum))
                        ) {
                            return { metadata };
                        }
                        try {
                            const { bytes, ...range }: HostFileRead = await host.read(
                                path,
                                offset,
                                maximum,
                                metadata ?? snapshot,
                                signal,
                            );
                            signal.throwIfAborted();
                            const read: HostEncodedRead = { ...range, ...this.#bytes(bytes) };
                            return metadata ? { metadata, read } : read;
                        } catch (cause: unknown) {
                            signal.throwIfAborted();
                            if (metadata === undefined) {
                                throw cause;
                            }
                            // Never turn a revoked grant or a machine-wide failure into a path result.
                            const readError: ConnectorHostErrorCode | null =
                                HostOperationError.code(cause) ===
                                ConnectorHostErrorCode.SnapshotChanged
                                    ? ConnectorHostErrorCode.SnapshotChanged
                                    : HostFolderDenied.pathCode(cause);
                            if (readError === null) {
                                throw cause;
                            }
                            return { metadata, readError };
                        }
                    },
                );
            }
            case ConnectorHostTool.FileDigest:
                return this.#serialize(
                    await host.digest(
                        args.text('path'),
                        HostFileSnapshotCodec.decode(args.record('snapshot')),
                        signal,
                    ),
                );
            case ConnectorHostTool.FileWrite:
                return this.#serialize({
                    writtenBytes: await host.write(
                        args.text('path'),
                        this.#input(args),
                        args.choice('mode', ConnectorHostWriteMode),
                        args.optionalDecimal('offset', 0n),
                    ),
                });
            case ConnectorHostTool.FileStat: {
                const follow: boolean = args.optionalBoolean('follow', false);
                return this.#paths(
                    args.text('path'),
                    args.list('additionalPaths'),
                    signal,
                    (path: string): Promise<HostFileMetadata> => host.stat(path, follow, signal),
                );
            }
            case ConnectorHostTool.FilePublish:
                await host.publish(args.text('source'), args.text('destination'));
                return '{"published":true}';
            case ConnectorHostTool.FileRename:
                await host.rename(args.text('source'), args.text('destination'));
                return '{"renamed":true}';
            case ConnectorHostTool.FileChmod:
                await host.chmod(args.text('path'), args.integer('mode'));
                return '{"changed":true}';
            case ConnectorHostTool.DirectoryList: {
                const additional: readonly string[] = args.list('additionalPaths');
                const offset: number = args.optionalInteger('offset', 0);
                const maximum: number = args.optionalInteger(
                    'maximumEntries',
                    ConnectorHostArgumentContracts.directoryPageSize(
                        this.#argumentBounds,
                        additional.length + 1,
                    ),
                );
                return this.#paths(
                    args.text('path'),
                    additional,
                    signal,
                    (path: string): Promise<HostDirectoryPage> =>
                        host.list(path, offset, maximum, signal),
                );
            }
            case ConnectorHostTool.DirectoryCreate:
                await host.mkdir(args.text('path'), args.boolean('recursive'));
                return '{"created":true}';
            case ConnectorHostTool.FileRemove:
                await host.remove(args.text('path'), args.boolean('recursive'));
                return '{"removed":true}';
            case ConnectorHostTool.ProcessStart:
                return this.#snapshot(
                    await host.start(
                        this.#process(args),
                        this.#bounds.defaultChunkBytes,
                        observation,
                    ),
                );
            case ConnectorHostTool.ProcessRead:
                return this.#snapshot(
                    await host.awaitOutput(
                        args.text('processId'),
                        args.optionalDecimal('stdoutOffset', 0n),
                        args.optionalDecimal('stderrOffset', 0n),
                        this.#maximumBytes(args),
                        args.optionalInteger('waitMs', 0),
                        signal,
                    ),
                );
            case ConnectorHostTool.ProcessWrite: {
                const id: string = args.text('processId');
                const bytes: Buffer = this.#input(args);
                const end: boolean = args.boolean('end');
                const waitMs: number = args.optionalInteger('awaitOutputMs', -1);
                if (waitMs < 0) {
                    await host.input(id, bytes, end, signal);
                    return '{"accepted":true}';
                }
                const output: HostProcessSnapshot = await host.inputWithOutput(
                    id,
                    bytes,
                    end,
                    args.optionalDecimal('stdoutOffset', 0n),
                    args.optionalDecimal('stderrOffset', 0n),
                    args.optionalInteger(
                        'maximumBytes',
                        this.#bounds.waitedOutputChunkBytes ?? this.#bounds.defaultChunkBytes,
                    ),
                    waitMs,
                    signal,
                );
                return `{"accepted":true,"output":${this.#snapshot(output)}}`;
            }
            case ConnectorHostTool.ProcessStop:
                await host.stop(args.text('processId'));
                return '{"stopped":true}';
            case ConnectorHostTool.ProcessRelease:
                await host.release(args.text('processId'));
                return '{"released":true}';
            case ConnectorHostTool.TerminalStart: {
                const request: HostTerminalRequest = {
                    ...this.#process(args),
                    cols: args.integer('cols'),
                    rows: args.integer('rows'),
                };
                return this.#terminal(
                    await host.terminals.start(
                        request,
                        this.#bounds.defaultChunkBytes,
                        observation,
                    ),
                );
            }
            case ConnectorHostTool.TerminalRead:
                return this.#terminal(
                    await host.terminals.output(
                        args.text('processId'),
                        args.optionalDecimal('offset', 0n),
                        this.#maximumBytes(args),
                    ),
                );
            case ConnectorHostTool.TerminalWrite:
                await host.terminals.input(args.text('processId'), this.#input(args), signal);
                return '{"accepted":true}';
            case ConnectorHostTool.TerminalResize:
                await host.terminals.resize(
                    args.text('processId'),
                    args.integer('cols'),
                    args.integer('rows'),
                );
                return '{"resized":true}';
            case ConnectorHostTool.TerminalStop:
                await host.terminals.stop(args.text('processId'));
                return '{"stopped":true}';
            case ConnectorHostTool.TerminalRelease:
                await host.terminals.release(args.text('processId'));
                return '{"released":true}';
            default:
                throw this.#unsupported();
        }
    }

    /** A read's `maximumBytes`, or this transport's default chunk when it is absent. */
    #maximumBytes(args: ConnectorHostArguments): number {
        return args.optionalInteger('maximumBytes', this.#bounds.defaultChunkBytes);
    }

    #unsupported(): HostOperationError {
        return new HostOperationError(
            ConnectorHostErrorCode.Unsupported,
            'This Connector does not offer the requested computer tool',
            true,
        );
    }

    /**
     * Launch fields already satisfy the contract; the host start still checks the typed request, including its
     * combined size, and refuses it definitively before any effect.
     *
     * @remarks
     * `null` and absence mean the same for every launch field, and an absent argument list or environment is empty.
     */
    #process(args: ConnectorHostArguments): HostProcessRequest {
        const retention: number | undefined = args.optionalInteger(
            'retentionAfterTimeoutMs',
            undefined,
        );
        return {
            executable: args.optionalText('executable', null),
            arguments: args.list('arguments'),
            shell: args.optionalChoice('shell', ConnectorHostShell, null),
            command: args.optionalText('command', null),
            directory: args.optionalText('directory', null),
            environment: args.map('environment'),
            timeoutMs: args.integer('timeoutMs'),
            ...(retention === undefined ? {} : { retentionAfterTimeoutMs: retention }),
        };
    }

    /**
     * Validate the whole request first, then authorize and observe each occurrence separately.
     * Only a path-specific refusal can be returned beside other results. Losing consent,
     * cancellation or a host failure discards the group and starts no further operations.
     */
    async #paths<Value>(
        first: string,
        additional: readonly string[],
        signal: AbortSignal,
        read: (path: string) => Promise<Value>,
    ): Promise<string> {
        if (additional.length === 0) {
            return this.#serialize(await read(first));
        }
        const paths: readonly string[] = [first, ...additional];
        for (const path of paths) {
            HostWorkspaceValidation.path(path, this.workspace.directory);
        }
        const results: ConnectorHostPathResult<Value>[] = [];
        for (const [index, path] of paths.entries()) {
            signal.throwIfAborted();
            try {
                results.push({ index, value: await read(path) });
            } catch (cause: unknown) {
                signal.throwIfAborted();
                const errorCode: ConnectorHostErrorCode | null = HostFolderDenied.pathCode(cause);
                if (errorCode === null) {
                    throw cause;
                }
                results.push({ index, errorCode });
            }
        }
        signal.throwIfAborted();
        return this.#serialize<ConnectorHostPathBatch<Value>>({ results });
    }

    /** The contract has already checked the encoding and the decoded size against the transport chunk. */
    #input(args: ConnectorHostArguments): Buffer {
        return Buffer.from(args.text('data'), args.choice('encoding', ConnectorHostByteEncoding));
    }

    #bytes(bytes: Buffer): Pick<HostEncodedRead, 'encoding' | 'data'> {
        try {
            const data: string = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
                bytes,
            );
            if (
                this.#bounds.compactEncodedBytes === true &&
                Buffer.byteLength(JSON.stringify(data)) > Math.ceil(bytes.byteLength / 3) * 4 + 2
            ) {
                return { encoding: 'base64', data: bytes.toString('base64') };
            }
            return {
                encoding: 'utf8',
                data,
            };
        } catch {
            return { encoding: 'base64', data: bytes.toString('base64') };
        }
    }

    #stream(stream: HostProcessOutput): HostJsonObject {
        return {
            offset: stream.offset.toString(),
            nextOffset: stream.nextOffset.toString(),
            endOffset: stream.endOffset.toString(),
            truncated: stream.truncated,
            ...this.#bytes(stream.bytes),
        };
    }

    #snapshot(snapshot: HostProcessSnapshot): string {
        return this.#serialize({
            ...snapshot,
            stdout: this.#stream(snapshot.stdout),
            stderr: this.#stream(snapshot.stderr),
        });
    }

    #terminal(snapshot: HostTerminalSnapshot): string {
        return this.#serialize({ ...snapshot, output: this.#stream(snapshot.output) });
    }

    #serialize<T>(value: T): string {
        return JSON.stringify(value, (_key: string, item: unknown): unknown =>
            typeof item === 'bigint' ? item.toString() : item,
        );
    }
}
