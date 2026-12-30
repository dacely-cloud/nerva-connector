// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ConnectorClock } from '../protocol/ConnectorClock.js';
import { ConnectorFileDownloadCodec } from 'nerva-connector-protocol/protocol/ConnectorFileDownloadCodec.js';
import {
    ConnectorFileDownloadSourceKind,
    type ConnectorFileDownloadHostArguments,
    type ConnectorFileDownloadHostRefused,
} from 'nerva-connector-protocol/protocol/ConnectorFileDownload.js';
import type { ConnectorFileDownloads } from './ConnectorFileDownloads.js';
import type {
    ConnectorDownloadSink,
    ConnectorTransferPreparation,
    ConnectorUploadSource,
} from './ConnectorDownloadRead.js';
import { HostFileReceive } from '../host/HostFileReceive.js';
import { HostFileDigest } from '../host/HostFileDigest.js';
import { windowsFiles } from '../host/HostWindowsFiles.js';
import { HostWorkspaceValidation } from '../host/HostWorkspaceValidation.js';
import { SignaturePurpose } from 'nerva-connector-protocol/identity/IdentityFormat.js';
import { ConnectorHostCodec } from 'nerva-connector-protocol/protocol/ConnectorHostCodec.js';
import { ConnectorHostLogs } from 'nerva-connector-protocol/protocol/ConnectorHostLogs.js';
import type { McpServerSummary } from 'nerva-connector-protocol/system/McpServerSummary.js';
import {
    ConnectorHostLimits,
    ConnectorHostTool,
    ConnectorHostOutcome,
    ConnectorHostErrorCode,
    type ConnectorHostPublication,
    type ConnectorHostPermit,
    type ConnectorHostResponse,
    type ConnectorHostCompletion,
    type ConnectorHostAcknowledgment,
    type ConnectorHostAcknowledged,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { ConnectorFolderAccess } from './ConnectorFolderAccess.js';
import {
    HostOperation,
    type HostFileSnapshot,
    type HostStdioProcess,
    type HostWorkspaceAccess,
} from '../host/HostWorkspaceTypes.js';
import type { ConnectorHostStdioPermit } from 'nerva-connector-protocol/protocol/ConnectorHostStdio.js';
import { ConnectorHostStdioLane } from './ConnectorHostStdioLane.js';
import { HostWorkspace } from '../host/HostWorkspace.js';
import { HostTerminal } from '../host/HostTerminal.js';
import { HostMcpProtocol, type HostJsonObject } from '../host/HostMcpProtocol.js';
import { HostMcpWorkspaceTools } from '../host/HostMcpWorkspaceTools.js';
import { HostWindowsBuild } from '../host/HostWindowsBuild.js';
import type { ConnectorClientIdentity } from './ConnectorClientConfiguration.js';
import {
    ConnectorPrivateDirectory,
    ConnectorDirectoryPurpose,
} from './ConnectorPrivateDirectory.js';
import { ConnectorHostGrant } from './ConnectorHostGrant.js';
import { type ConnectorHostLocalGrant } from './ConnectorHostGrantTypes.js';
import { ConnectorHostJournal } from './ConnectorHostJournal.js';
import { ConnectorHostProof } from './ConnectorHostProof.js';
import { ConnectorHostFailure } from './ConnectorHostFailure.js';
import { ConnectorHostDiagnostics } from './ConnectorHostDiagnostics.js';
import { ConnectorHostObservationAccess } from './ConnectorHostObservationAccess.js';
import { HostOperationError } from '../host/HostOperationError.js';
import { ConnectorHostObservedStart } from 'nerva-connector-protocol/protocol/ConnectorHostObservationProtocol.js';
import { ConnectorHostObservedStartCodec as ObservedStart } from 'nerva-connector-protocol/protocol/ConnectorHostObservedStartCodec.js';
import {
    type ConnectorHostObservationConnection,
    type ConnectorHostObservationOwned,
    type ConnectorHostObservationPrepared,
} from './ConnectorHostObservationOwners.js';
import type { ConnectorHostObservationCapability } from 'nerva-connector-protocol/protocol/ConnectorHostObservationCapability.js';
import type { ConnectorActivityHandle, ConnectorActivitySink } from './ConnectorActivity.js';
import { ConnectorConnectionLog } from './ConnectorConnectionLog.js';
import { HostDesktopError } from '../host/HostDesktopError.js';
import { ConnectorActivityArguments } from './ConnectorActivityArguments.js';
import { WindowsStateError } from '../windows/WindowsStateProtocol.js';

/** What the periodic check of the saved full-computer approval found when it retired the owner. */
const HostConsentCheck = {
    /** The saved approval no longer exists. */
    Removed: 'removed',
    /** The saved approval differs from the one this owner was loaded with. */
    Changed: 'changed',
    /** The saved approval could not be read or verified. */
    Unreadable: 'unreadable',
} as const;

/** Allowed values derive from the runtime mapping. */
type HostConsentCheck = (typeof HostConsentCheck)[keyof typeof HostConsentCheck];

/** The consent one admitted operation claims: the grant it was issued under, its expiry and the tools it uses. */
interface ConnectorHostConsentClaim {
    readonly grantId: string;
    readonly grantRevision: bigint;
    /** Null for work that was admitted in time and whose own channel enforces later permits. */
    readonly expiresAtMs: bigint | null;
    readonly tools: readonly ConnectorHostTool[];
}

/** One verified delivery of an original host permit, bound to the lease it arrived on. */
export interface ConnectorHostDelivery {
    /** The canonical permit as delivered. */
    readonly permit: ConnectorHostPermit;
    /** The lease the delivery arrived on; its completion is signed for this lease. */
    readonly leaseId: string;
    /** The original's single response, shared by every delivery of that original. */
    readonly response: Promise<ConnectorHostResponse>;
}

/** Paired host effects are independently consented, backend-authorized and retained before any operation executes. */
export class ConnectorClientHost implements AsyncDisposable {
    readonly #stop: AbortController = new AbortController();
    readonly #transfers: Set<Promise<void>> = new Set();
    readonly #observations: ConnectorHostObservationAccess | null;
    readonly #activity: ConnectorActivitySink | null;
    #workspace: HostWorkspace | null = null;
    #tools: HostMcpWorkspaceTools | null = null;
    #diagnostics: ConnectorHostDiagnostics | null = null;
    #stdio: ConnectorHostStdioLane | null = null;
    #permit: ConnectorHostPermit | null = null;
    #task: Promise<ConnectorHostResponse> | null = null;
    #closed: boolean = false;
    #failed: boolean = false;
    #linkClose: (() => void) | null = null;
    #inspection: Promise<void> | null = null;
    #disposal: Promise<void> | null = null;
    readonly #timer: NodeJS.Timeout;
    /**
     * Watch consent throughout the lifetime of the paired host owner.
     *
     * @param identity - Device identity that owns the local approval
     * @param grant - Installed approval checked again before host effects
     * @param journal - Durable host requests and results for this approval
     * @param observationProtocol - Negotiated observation support, if enabled
     * @param activity - Local observer for fresh operations
     * @param log - Local diagnostics for consent changes and operation failures
     */
    private constructor(
        public readonly identity: ConnectorClientIdentity,
        public readonly grant: ConnectorHostLocalGrant,
        public readonly journal: ConnectorHostJournal,
        observationProtocol: typeof ConnectorHostObservedStart.Protocol | null,
        activity: ConnectorActivitySink | null,
        public readonly log: ConnectorConnectionLog | null,
    ) {
        this.#activity = activity;
        this.#observations =
            observationProtocol === ConnectorHostObservedStart.Protocol
                ? new ConnectorHostObservationAccess(identity, grant, {
                      runtime: (): string | null => this.#workspace?.observationRuntimeId ?? null,
                      active: (): void => this.#active(),
                      publication: (leaseId: string): ConnectorHostPublication =>
                          this.observationPublication(leaseId),
                  })
                : null;
        this.#timer = setInterval((): void => {
            if (this.#inspection === null) {
                const task: Promise<void> = this.#inspect();
                this.#inspection = task;
                void this.#observeInspection(task);
            }
        }, 1000);
        this.#timer.unref();
    }

    /**
     * Load the approved host workspace and its retained journal.
     *
     * @remarks
     * Snapshot reads reserve room for base64 expansion and signed range metadata in each
     * host response. Downloads carry the file bytes on a separate data connection.
     *
     * @param identity - Device identity that selects the installed grant
     * @param observationProtocol - Optional negotiated observation protocol
     * @param activity - Local observer of fresh requests, including refusals and failures
     * @param log - Local diagnostics for the owner
     * @returns The paired host owner, or null when the computer has no saved grant
     */
    public static async load(
        identity: ConnectorClientIdentity,
        observationProtocol: typeof ConnectorHostObservedStart.Protocol | null = null,
        activity: ConnectorActivitySink | null = null,
        log: ConnectorConnectionLog | null = null,
    ): Promise<ConnectorClientHost | null> {
        if (
            observationProtocol !== null &&
            observationProtocol !== ConnectorHostObservedStart.Protocol
        ) {
            throw new Error('Unsupported host observation activation');
        }
        const grant: ConnectorHostLocalGrant | null = await ConnectorHostGrant.read(identity);
        if (grant === null) {
            return null;
        }
        if (!grant.journalInitialized) {
            throw new Error('Host setup is incomplete; repeat the explicit local approval');
        }
        if (identity.settings.slot !== 0) {
            throw new Error('Host grants require primary connector slot zero');
        }
        const owner: ConnectorPrivateDirectory = await ConnectorPrivateDirectory.open(
            ConnectorHostGrant.directory(identity),
            ConnectorDirectoryPurpose.Installation,
        );
        let journal: ConnectorHostJournal | null = null;
        let host: ConnectorClientHost | null = null;
        try {
            journal = await ConnectorHostJournal.load(owner, identity, grant);
            host = new ConnectorClientHost(
                identity,
                grant,
                journal,
                observationProtocol,
                activity,
                log,
            );
            if (grant.profile.enabled) {
                const windowsLauncher: string | undefined =
                    process.platform === 'win32'
                        ? await HostWindowsBuild.verifiedExecutable()
                        : undefined;
                const terminalSupported: boolean = await HostTerminal.available(windowsLauncher);
                host.#workspace = await HostWorkspace.create({
                    directory: grant.profile.directory,
                    shareMcp: true,
                    authorization: {
                        authorize: (access: HostWorkspaceAccess): Promise<void> =>
                            host === null
                                ? Promise.reject(new Error('Host owner unavailable'))
                                : host.#authorize(access),
                    },
                    ...(windowsLauncher !== undefined ? { windowsLauncher } : {}),
                    ended: (processId: string): void => activity?.ended(processId),
                });
                if (!grant.folders) {
                    host.#diagnostics = new ConnectorHostDiagnostics(grant.profile.directory);
                }
                const owner: ConnectorClientHost = host;
                host.#stdio = new ConnectorHostStdioLane(
                    identity,
                    grant,
                    {
                        authorize: (permit: ConnectorHostStdioPermit): Promise<void> =>
                            owner.#authorizeStdio(permit),
                        active: (): boolean => !owner.#closed && !owner.failed,
                        process: (processId: string): HostStdioProcess | null =>
                            owner.#workspace?.stdio(processId) ?? null,
                    },
                    activity,
                    log,
                );
                host.#tools = new HostMcpWorkspaceTools(
                    host.#workspace,
                    host.#stop.signal,
                    {
                        maximumChunkBytes: ConnectorHostLimits.chunkBytes,
                        defaultChunkBytes: ConnectorHostLimits.chunkBytes,
                        waitedOutputChunkBytes: 2 * ConnectorHostLimits.chunkBytes,
                        maximumOutputBytes: ConnectorHostLimits.outputBytes,
                        maximumSnapshotBytes: ConnectorHostLimits.resultBytes / 2,
                        maximumDirectoryEntries: ConnectorHostLimits.directoryEntries,
                        compactEncodedBytes: true,
                    },
                    terminalSupported,
                );
            }
            return host;
        } catch (caught: unknown) {
            if (host !== null) {
                await host[Symbol.asyncDispose]();
            } else if (journal !== null) {
                await journal[Symbol.asyncDispose]();
            } else {
                await owner[Symbol.asyncDispose]();
            }
            throw caught;
        }
    }
    /**
     * The servers saved in this computer's `/mcp`, for the inventory report.
     *
     * @returns Their summaries, or null when full computer access is off or the catalog cannot be read now
     */
    public async mcpServers(): Promise<readonly McpServerSummary[] | null> {
        return (await this.#diagnostics?.mcpServers()) ?? null;
    }
    /** List running MCP servers, returning an empty list when host diagnostics are unavailable. */
    public async runningServers(): Promise<readonly string[]> {
        return this.#workspace && this.#diagnostics
            ? await this.#diagnostics.runningServers(this.#workspace)
            : [];
    }
    /** Durability or consent failures retire this owner and the connection that published it. */
    public get failed(): boolean {
        return this.#failed || this.journal.failed;
    }
    /** Whether a request or anything it started and that still works runs on this computer. */
    public get busy(): boolean {
        return this.#task !== null || this.#transfers.size > 0 || this.#workspace?.busy === true;
    }
    /**
     * Calls `take` in the same step in which this owner is found idle, terminals included.
     *
     * @param take - Ends the admission of new work, or refuses because another lane runs something
     * @returns What `take` returned, or false while something runs here
     */
    public async whenIdle(take: () => boolean): Promise<boolean> {
        const idle: () => boolean = (): boolean =>
            this.#task === null && this.#transfers.size === 0 && take();
        return this.#workspace === null ? idle() : await this.#workspace.whenIdle(idle);
    }
    /** Default construction advertises no observation support; only trusted current-cohort activation enables this local lane. */
    public get observationEnabled(): boolean {
        return this.#observations?.enabled ?? false;
    }

    /** Read metadata uses independently verified current authority and never installs a synthetic effect permit. */
    public async observe(
        raw: unknown,
        connection: ConnectorHostObservationConnection,
    ): Promise<ConnectorHostObservationOwned> {
        return await this.#observationSupport().observe(raw, connection);
    }
    /** Delivery checks current consent after asynchronous native revision waits. */
    public async inspectObservation(
        owned: ConnectorHostObservationOwned,
        connection: ConnectorHostObservationConnection,
    ): Promise<void> {
        await this.#observationSupport().inspect(owned, connection);
    }
    /** A fresh server challenge starts one exact local companion attempt. */
    public observationCapability(
        companionNonce: string,
        connection: ConnectorHostObservationConnection,
    ): ConnectorHostObservationCapability {
        return this.#observationSupport().capability(companionNonce, connection);
    }
    /** The installed private authority must activate the exact current challenge, lease, profile and runtime. */
    public activateObservation(
        raw: unknown,
        companionNonce: string,
        connection: ConnectorHostObservationConnection,
    ): void {
        this.#observationSupport().activate(raw, companionNonce, connection);
    }
    /** Side closure invalidates only that attempt, retaining native owners and exact original effects. */
    public deactivateObservation(companionNonce: string): void {
        this.#observations?.deactivate(companionNonce);
    }
    #observationSupport(): ConnectorHostObservationAccess {
        this.#active();
        if (this.#observations === null) {
            throw new Error('Host observation support is inactive');
        }
        return this.#observations;
    }
    /** The streaming stdio lane, present while full computer access is enabled. */
    public get stdio(): ConnectorHostStdioLane | null {
        return this.#stdio;
    }
    /** A current transport supplies only its close callback, never account or local authority. */
    public bindLink(close: (() => void) | null): void {
        this.#linkClose = close;
    }
    /** Publication advertises the complete signed local consent, including explicit disablement. */
    public publication(leaseId: string): ConnectorHostPublication {
        return this.#publication(leaseId, false);
    }
    /** Only an explicitly negotiated metadata companion may transmit the extended capability publication. */
    public observationPublication(leaseId: string): ConnectorHostPublication {
        if (!this.observationEnabled) {
            throw new Error('Host observation support is inactive');
        }
        return this.#publication(leaseId, true);
    }
    #publication(leaseId: string, observation: boolean): ConnectorHostPublication {
        this.#active();
        const value: Omit<ConnectorHostPublication, 'signature'> = {
            enrollmentId: this.grant.enrollmentId,
            leaseId,
            journalId: this.grant.journalId,
            profile: this.grant.profile,
            ...(observation ? { observationProtocol: ConnectorHostObservedStart.Protocol } : {}),
        };
        return {
            ...value,
            signature: ConnectorHostProof.sign(
                this.identity.key,
                SignaturePurpose.HostProfile,
                ConnectorHostProof.publication(value),
            ),
        };
    }
    /**
     * Only one exact original may be joined; a fresh Started marker precedes the first local effect.
     *
     * @param input - The permit as delivered on `leaseId`
     * @param leaseId - The current connection lease
     * @param expiresAtMs - When that lease expires
     * @returns The completion signed for `leaseId`
     * @throws Error if the permit is not valid for this lease or another original is in progress
     */
    public async execute(
        input: ConnectorHostPermit,
        leaseId: string,
        expiresAtMs: bigint,
    ): Promise<ConnectorHostCompletion> {
        return await this.complete(this.accept(input, leaseId, expiresAtMs));
    }

    /**
     * Verify one delivery of an original host permit and join its operation, starting it when none is in progress.
     *
     * @remarks
     * Verification finishes before this returns, so a renewed lease can attach its re-delivered permit while the
     * operation started for an earlier lease is still running. A matching re-delivery adds no work: it shares the
     * single in-progress response and becomes the permit that later consent checks of that operation read.
     *
     * @param input - The permit as delivered on `leaseId`
     * @param leaseId - The current connection lease
     * @param expiresAtMs - Lease expiration as Unix time in milliseconds
     * @param downloads - Primary connection that owns any fresh whole-file preparation
     * @returns The accepted delivery and the original's shared response
     * @throws Error if the permit is not valid for this lease or another original is in progress
     */
    public accept(
        input: ConnectorHostPermit,
        leaseId: string,
        expiresAtMs: bigint,
        downloads: ConnectorFileDownloads | null = null,
    ): ConnectorHostDelivery {
        const permit: ConnectorHostPermit = ConnectorHostCodec.permit(
            JSON.parse(ConnectorHostCodec.encode(input)),
        );
        this.#binding(permit, leaseId);
        const now: bigint = BigInt(Date.now());
        if (
            permit.authorityId !== this.grant.authorityId ||
            !ConnectorClock.issued(permit.issuedAtMs, now) ||
            permit.expiresAtMs <= now ||
            permit.expiresAtMs > expiresAtMs ||
            ConnectorHostProof.digest(ConnectorHostCodec.encode(permit.request)) !==
                permit.requestHash ||
            !ConnectorHostProof.verify(
                this.identity.authority.publicKey,
                SignaturePurpose.HostPermit,
                ConnectorHostProof.permit(permit),
                permit.signature,
            )
        ) {
            throw new Error('Paired host permit denied');
        }
        if (
            this.#task !== null &&
            (this.#permit === null ||
                this.#permit.jobId !== permit.jobId ||
                this.#permit.sequence !== permit.sequence ||
                this.#permit.dispatchId !== permit.dispatchId ||
                this.#permit.requestHash !== permit.requestHash)
        ) {
            throw new Error('Another host original is already in progress');
        }
        this.#permit = permit;
        this.#task ??= this.#run(permit, downloads);
        return { permit, leaseId, response: this.#task };
    }

    /**
     * Wait for an accepted delivery's original and sign its result for the lease that delivery arrived on.
     *
     * @param delivery - A delivery this owner accepted
     * @returns The completion signed for the delivery's lease
     * @throws Error if the original operation failed
     */
    public async complete(delivery: ConnectorHostDelivery): Promise<ConnectorHostCompletion> {
        const response: ConnectorHostResponse = await delivery.response;
        const completion: Omit<ConnectorHostCompletion, 'signature'> = {
            enrollmentId: delivery.permit.enrollmentId,
            leaseId: delivery.leaseId,
            journalId: delivery.permit.journalId,
            jobId: delivery.permit.jobId,
            sequence: delivery.permit.sequence,
            dispatchId: delivery.permit.dispatchId,
            requestHash: delivery.permit.requestHash,
            responseHash: ConnectorHostProof.responseHash(response),
            response,
        };
        return {
            ...completion,
            signature: ConnectorHostProof.sign(
                this.identity.key,
                SignaturePurpose.HostResult,
                ConnectorHostProof.completion(completion),
            ),
        };
    }
    /** Signed cloud completion is committed locally before device compaction confirmation is sent. */
    public async acknowledge(
        input: ConnectorHostAcknowledgment,
        leaseId: string,
    ): Promise<ConnectorHostAcknowledged> {
        const acknowledgment: ConnectorHostAcknowledgment = ConnectorHostCodec.acknowledgment(
            JSON.parse(ConnectorHostCodec.encode(input)),
        );
        this.#binding(acknowledgment, leaseId);
        if (
            acknowledgment.authorityId !== this.grant.authorityId ||
            !ConnectorHostProof.verify(
                this.identity.authority.publicKey,
                SignaturePurpose.HostAcknowledgment,
                ConnectorHostProof.acknowledgment(acknowledgment),
                acknowledgment.signature,
            )
        ) {
            throw new Error('Host acknowledgment denied');
        }
        await this.#task;
        await this.journal.acknowledge(acknowledgment);
        const { authorityId: _authorityId, signature: _signature, ...receipt } = acknowledgment;
        return {
            ...receipt,
            signature: ConnectorHostProof.sign(
                this.identity.key,
                SignaturePurpose.HostAcknowledged,
                ConnectorHostProof.acknowledged(receipt),
            ),
        };
    }
    /** Revoke future operations, join current effects and stop owned processes before releasing history. */
    public async [Symbol.asyncDispose](): Promise<void> {
        const disposal: Promise<void> = this.#disposal ?? this.#dispose();
        this.#disposal = disposal;
        try {
            await disposal;
        } catch (caught: unknown) {
            if (this.#disposal === disposal) {
                this.#disposal = null;
            }
            throw caught;
        }
    }
    async #dispose(): Promise<void> {
        this.#closed = true;
        clearInterval(this.#timer);
        this.#stdio?.revoke();
        this.#stop.abort();
        this.#observations?.stop();
        this.#linkClose = null;
        await Promise.allSettled(this.#transfers);
        const outcomes: readonly PromiseSettledResult<void>[] = await Promise.allSettled([
            ...(this.#workspace === null ? [] : [this.#workspace[Symbol.asyncDispose]()]),
            ...(this.#task === null ? [] : [this.#join(this.#task)]),
            ...(this.#inspection === null ? [] : [this.#inspection]),
            ...(this.#observations === null ? [] : [this.#observations.join()]),
        ]);
        const failed: readonly PromiseRejectedResult[] = outcomes.filter(
            (result: PromiseSettledResult<void>): result is PromiseRejectedResult =>
                result.status === 'rejected',
        );
        this.#observations?.[Symbol.dispose]();
        if (failed.length > 0) {
            throw new AggregateError(
                failed.map((result: PromiseRejectedResult): unknown => result.reason),
                'Paired host shutdown failed',
            );
        }
        await this.journal[Symbol.asyncDispose]();
    }
    async #join(task: Promise<ConnectorHostResponse>): Promise<void> {
        await task;
    }
    /** The single in-progress original releases this owner's work slot as soon as it settles. */
    async #run(
        permit: ConnectorHostPermit,
        downloads: ConnectorFileDownloads | null,
    ): Promise<ConnectorHostResponse> {
        try {
            return await this.#perform(permit, downloads);
        } finally {
            this.#task = null;
            this.#permit = null;
        }
    }
    async #perform(
        permit: ConnectorHostPermit,
        downloads: ConnectorFileDownloads | null,
    ): Promise<ConnectorHostResponse> {
        if (this.journal.snapshot.pending === null && BigInt(Date.now()) > permit.startByMs) {
            return await this.#expired(permit);
        }
        const fresh: boolean = await this.journal.begin(permit);
        const retained: ConnectorHostResponse | null | undefined =
            this.journal.snapshot.pending?.response;
        if (retained != null) {
            return retained;
        }
        if (!fresh) {
            return await this.#interrupted(permit);
        }
        let response: ConnectorHostResponse;
        const activity: ConnectorActivityHandle | null =
            this.#activity?.begin({
                jobId: permit.jobId,
                toolName: permit.request.toolName,
                argumentsJson: permit.request.argumentsJson,
            }) ?? null;
        try {
            await this.#authorize();
        } catch (caught: unknown) {
            response = {
                outcome: ConnectorHostOutcome.Failed,
                resultJson: null,
                errorCode: ConnectorHostErrorCode.AdmissionDenied,
                ...ConnectorHostFailure.explain(caught),
            };
            activity?.finish(false, null);
            this.log?.record('host-operation-failed', {
                tool: permit.request.toolName,
                jobId: permit.jobId,
                outcome: response.outcome,
                code: response.errorCode,
                ...ConnectorConnectionLog.failure(caught),
            });
            await this.journal.complete(permit, response);
            return response;
        }
        let observation: ConnectorHostObservationPrepared | null = null;
        try {
            if (this.#tools === null) {
                throw new HostOperationError(
                    ConnectorHostErrorCode.AdmissionDenied,
                    'Host workspace unavailable because full computer access is not enabled',
                    true,
                );
            }
            let argumentsJson: string = permit.request.argumentsJson;
            try {
                if (ObservedStart.read(permit.request) !== null) {
                    if (this.#observations === null) {
                        throw new HostOperationError(
                            ConnectorHostErrorCode.Unsupported,
                            'Host observation support is inactive',
                            true,
                        );
                    }
                    observation = this.#observations.prepare(permit);
                    argumentsJson = observation.argumentsJson;
                }
            } catch (error: unknown) {
                if (error instanceof HostOperationError) {
                    throw error;
                }
                throw new HostOperationError(
                    ConnectorHostErrorCode.InvalidRequest,
                    'Invalid observed host start',
                    true,
                    { cause: error },
                );
            }
            const argumentsValue: HostJsonObject = ConnectorClientHost.#arguments(argumentsJson);
            if (
                permit.request.toolName === ConnectorHostTool.ProcessWrite &&
                argumentsValue['awaitOutputMs'] !== undefined &&
                !this.grant.profile.tools.includes(ConnectorHostTool.ProcessRead)
            ) {
                throw new HostOperationError(
                    ConnectorHostErrorCode.AdmissionDenied,
                    'Waiting for output on process_write also requires process_read access',
                    true,
                );
            }
            const resultJson: string =
                (permit.request.toolName === ConnectorHostTool.FileRead ||
                    permit.request.toolName === ConnectorHostTool.FileWrite) &&
                (Object.hasOwn(argumentsValue, 'downloadId') ||
                    Object.hasOwn(argumentsValue, 'write') ||
                    Object.hasOwn(argumentsValue, 'files'))
                    ? await this.#prepareTransfers(permit, argumentsValue, downloads)
                    : permit.request.toolName === ConnectorHostTool.ComputerInfo &&
                        ConnectorHostLogs.requested(argumentsValue) &&
                        this.#diagnostics !== null &&
                        this.#workspace !== null
                      ? await this.#diagnostics.read(
                            argumentsValue,
                            this.#workspace,
                            this.grant.profile.tools,
                        )
                      : await this.#tools.call(
                            permit.request.toolName,
                            argumentsValue,
                            observation?.binding,
                        );
            this.#diagnostics?.observe(permit.request.toolName, argumentsValue, resultJson);
            response = ConnectorHostCodec.response({
                outcome: ConnectorHostOutcome.Succeeded,
                resultJson,
                errorCode: null,
            });
        } catch (caught: unknown) {
            response = ConnectorHostFailure.response(permit.request.toolName, caught);
            this.log?.record('host-operation-failed', {
                tool: permit.request.toolName,
                jobId: permit.jobId,
                outcome: response.outcome,
                code: response.errorCode,
                ...ConnectorConnectionLog.failure(caught),
                ...(caught instanceof HostDesktopError
                    ? {
                          operation: caught.operation,
                          nativeReason: caught.reason,
                          nativeCode: caught.nativeCode,
                      }
                    : {}),
            });
        }
        if (observation !== null && this.#observations !== null) {
            try {
                this.#observations.complete(permit, response);
            } catch {
                response = {
                    outcome: ConnectorHostOutcome.Indeterminate,
                    errorCode: ConnectorHostErrorCode.OperationFailed,
                    resultJson: null,
                };
            }
        }
        activity?.finish(response.outcome === ConnectorHostOutcome.Succeeded, response.resultJson);
        if (
            permit.request.toolName === ConnectorHostTool.ApplicationOpen &&
            response.resultJson !== null
        ) {
            const result: ConnectorActivityArguments = ConnectorActivityArguments.parse(
                response.resultJson,
            );
            this.log?.record('host-application-result', {
                jobId: permit.jobId,
                status: result.text('status'),
                windowObserved: result.flag('windowObserved'),
            });
        }
        await this.journal.complete(permit, response);
        this.#lifecycle(permit, response);
        return response;
    }
    /**
     * Tells the stdio lane what a completed process lifecycle operation did.
     *
     * @remarks
     * A successful `process_start` records the original a channel permit must name, with the hash of the exact
     * response its completion signs; a successful `process_stop` or `process_release` lets that process's channel
     * finish with `exit` and close. Called after the response was journaled, so a channel never names an original
     * this computer could still answer differently.
     */
    #lifecycle(permit: ConnectorHostPermit, response: ConnectorHostResponse): void {
        if (this.#stdio === null || response.outcome !== ConnectorHostOutcome.Succeeded) {
            return;
        }
        if (permit.request.toolName === ConnectorHostTool.ProcessStart) {
            const processId: string = ConnectorActivityArguments.parse(response.resultJson).text(
                'processId',
            );
            if (processId !== '') {
                this.#stdio.started(processId, {
                    jobId: permit.jobId,
                    sequence: permit.sequence,
                    requestHash: permit.requestHash,
                    responseHash: ConnectorHostProof.responseHash(response),
                });
            }
        } else if (permit.request.toolName === ConnectorHostTool.ProcessStop) {
            this.#stdio.stopped(
                ConnectorActivityArguments.parse(permit.request.argumentsJson).text('processId'),
            );
        } else if (permit.request.toolName === ConnectorHostTool.ProcessRelease) {
            this.#stdio.released(
                ConnectorActivityArguments.parse(permit.request.argumentsJson).text('processId'),
            );
        }
    }
    /**
     * A started original whose operation is no longer running and left no response is answered as interrupted.
     *
     * @remarks
     * This is the in-process form of what {@link ConnectorHostJournal.load} records after a restart. Throwing here
     * retired the socket, and the server re-delivered the same original on every reconnect, so the connector looped
     * forever with nothing completing it. The original is never started again: its effect stays indeterminate and
     * that outcome is the signed result.
     */
    /**
     * An original that reaches this computer after its start deadline is answered as expired and never started.
     *
     * @remarks
     * A computer that was offline, or refused every permit, kept the original waiting; when it came back it ran every
     * such request, however old, before the one just asked for. The answer is a definite failure, because nothing
     * ran, and it is journaled like any result, so every later delivery returns it unchanged. An original that did
     * start before its deadline keeps its own result or becomes interrupted as before.
     */
    async #expired(permit: ConnectorHostPermit): Promise<ConnectorHostResponse> {
        const response: ConnectorHostResponse = {
            outcome: ConnectorHostOutcome.Failed,
            resultJson: null,
            errorCode: ConnectorHostErrorCode.Expired,
        };
        await this.journal.decline(permit, response);
        return response;
    }
    async #interrupted(permit: ConnectorHostPermit): Promise<ConnectorHostResponse> {
        const response: ConnectorHostResponse = {
            outcome: ConnectorHostOutcome.Indeterminate,
            resultJson: null,
            errorCode: ConnectorHostErrorCode.Interrupted,
        };
        await this.journal.complete(permit, response);
        return response;
    }
    /**
     * The operation's own arguments, from the exact JSON text the permit carries.
     *
     * @throws {HostOperationError} `invalid-request`, definitive, when the text is not a bounded JSON object
     */
    static #arguments(argumentsJson: string): HostJsonObject {
        try {
            const raw: unknown = JSON.parse(argumentsJson);
            return HostMcpProtocol.request({
                jsonrpc: '2.0',
                id: 'paired-host',
                method: 'tools/call',
                params: raw,
            }).params;
        } catch (cause: unknown) {
            throw new HostOperationError(
                ConnectorHostErrorCode.InvalidRequest,
                'Host operation arguments must be one JSON object',
                true,
                { cause },
            );
        }
    }
    /**
     * Prepare one file, or every file of a batch that passes its own checks.
     *
     * @returns The answer of the operation. A batch names each refused file with its own reason.
     * @throws When the arguments are invalid, or the only file could not be prepared
     */
    async #prepareTransfers(
        permit: ConnectorHostPermit,
        raw: HostJsonObject,
        downloads: ConnectorFileDownloads | null,
    ): Promise<string> {
        if (downloads === null || this.#workspace === null) {
            throw new HostOperationError(
                ConnectorHostErrorCode.Unsupported,
                'Connector file transfer unavailable',
                true,
            );
        }
        const many: boolean = Object.hasOwn(raw, 'files');
        let files: readonly ConnectorFileDownloadHostArguments[];
        try {
            files = many
                ? ConnectorFileDownloadCodec.hostBatch(raw).files
                : [ConnectorFileDownloadCodec.hostArguments(raw)];
        } catch (cause: unknown) {
            throw new HostOperationError(
                ConnectorHostErrorCode.InvalidRequest,
                'Invalid host file transfer arguments',
                true,
                { cause },
            );
        }
        const { directory }: HostWorkspace = this.#workspace;
        const settled: readonly PromiseSettledResult<string>[] = await Promise.allSettled(
            files.map((file: ConnectorFileDownloadHostArguments): Promise<string> =>
                this.#prepareTransfer(permit, file, directory, downloads),
            ),
        );
        if (!many) {
            const [only]: readonly PromiseSettledResult<string>[] = settled;
            if (only?.status !== 'fulfilled') {
                throw only?.reason ?? new Error('Missing file transfer preparation');
            }
            return JSON.stringify({ downloadId: only.value });
        }
        const downloadIds: string[] = [];
        const refused: ConnectorFileDownloadHostRefused[] = [];
        for (const [index, { downloadId }] of files.entries()) {
            const result: PromiseSettledResult<string> | undefined = settled[index];
            if (result?.status === 'fulfilled') {
                downloadIds.push(result.value);
            } else {
                const errorCode: ConnectorHostErrorCode = HostOperationError.code(result?.reason);
                refused.push({ downloadId, errorCode });
                this.log?.record('host-operation-failed', {
                    tool: permit.request.toolName,
                    jobId: permit.jobId,
                    outcome: ConnectorHostOutcome.Failed,
                    code: errorCode,
                    ...ConnectorConnectionLog.failure(result?.reason),
                });
            }
        }
        return JSON.stringify({ downloadIds, refused });
    }

    /** Capture the approved read generation or write parent and retain the original grant claims. */
    async #prepareTransfer(
        permit: ConnectorHostPermit,
        args: ConnectorFileDownloadHostArguments,
        directory: string,
        downloads: ConnectorFileDownloads,
    ): Promise<string> {
        const tool: ConnectorHostTool = permit.request.toolName;
        if ((tool === ConnectorHostTool.FileWrite) !== (args.write !== undefined)) {
            throw new HostOperationError(
                ConnectorHostErrorCode.InvalidRequest,
                'The file transfer direction must match its approved operation',
                true,
            );
        }
        const path: string = HostWorkspaceValidation.path(args.path, directory);
        const access: HostWorkspaceAccess = {
            operation: args.write === undefined ? HostOperation.Read : HostOperation.Write,
            path,
            destinationPath: null,
            processId: null,
        };
        const grantId: string = permit.request.grantId;
        const grantRevision: bigint = permit.request.grantRevision;
        const tools: readonly ConnectorHostTool[] =
            args.write?.replaces === undefined ? [tool] : [tool, ConnectorHostTool.FileRename];
        const claim: ConnectorHostConsentClaim = {
            grantId,
            grantRevision,
            expiresAtMs: null,
            tools,
        };
        // Deferred transfers do not enter HostWorkspace's ordinary file-operation lane.
        const authorize = async (snapshot?: HostFileSnapshot): Promise<void> => {
            await this.#consent(claim, [access], snapshot);
            if (windowsFiles) {
                await windowsFiles.check(path);
            }
        };
        await authorize();
        const prepare = (snapshot?: HostFileSnapshot): ConnectorTransferPreparation => ({
            transferId: args.downloadId,
            jobId: permit.jobId,
            source: {
                kind: ConnectorFileDownloadSourceKind.Host,
                path: args.path,
                grantId,
                grantRevision: grantRevision.toString(),
            },
            signal: this.#stop.signal,
            authorize: (): Promise<void> => authorize(snapshot),
        });
        if (args.write === undefined) {
            const snapshot: HostFileSnapshot = await HostFileDigest.capture(path);
            downloads.prepare({
                ...prepare(snapshot),
                stream: (sink: ConnectorDownloadSink, signal: AbortSignal): Promise<void> =>
                    this.#transfer((): Promise<void> =>
                        HostFileDigest.stream(path, snapshot, sink, signal),
                    ),
            });
        } else {
            const target: HostFileReceive = await HostFileReceive.prepare(path, args.write);
            downloads.prepare({
                ...prepare(),
                write: args.write,
                receive: (source: ConnectorUploadSource, signal: AbortSignal): Promise<void> =>
                    this.#transfer((): Promise<void> => target.receive(source, signal)),
            });
        }
        return args.downloadId;
    }

    /** Shutdown joins both readers and writers through release of their handles and private staging. */
    async #transfer(start: () => Promise<void>): Promise<void> {
        this.#active();
        const task: Promise<void> = start();
        this.#transfers.add(task);
        try {
            await task;
        } finally {
            this.#transfers.delete(task);
        }
    }

    /** Every refusal precedes the operation, so each one is a definitive admission denial. */
    async #authorize(access?: HostWorkspaceAccess): Promise<void> {
        const permit: ConnectorHostPermit | null = this.#permit;
        await this.#consent(
            permit === null
                ? null
                : {
                      grantId: permit.request.grantId,
                      grantRevision: permit.request.grantRevision,
                      expiresAtMs: permit.expiresAtMs,
                      tools:
                          permit.request.toolName === ConnectorHostTool.FileRead &&
                          access?.operation === HostOperation.Stat
                              ? [ConnectorHostTool.FileRead, ConnectorHostTool.FileStat]
                              : [permit.request.toolName],
                  },
            access === undefined ? [] : [access],
        );
    }
    /**
     * Admits a stdio channel by the same consent check a durable `process_read` and `process_write` pass.
     *
     * @remarks
     * The permit's grant and revision must match the saved approval, which must allow both tools, and approved-folder
     * access, which admits no process operation, refuses it like the durable path does.
     */
    async #authorizeStdio(permit: ConnectorHostStdioPermit): Promise<void> {
        const access: Omit<HostWorkspaceAccess, 'operation'> = {
            path: null,
            destinationPath: null,
            processId: permit.processId,
        };
        await this.#consent(
            {
                grantId: permit.grantId,
                grantRevision: permit.grantRevision,
                expiresAtMs: permit.expiresAtMs,
                tools: [ConnectorHostTool.ProcessRead, ConnectorHostTool.ProcessWrite],
            },
            [
                { ...access, operation: HostOperation.Output },
                { ...access, operation: HostOperation.Input },
            ],
        );
    }
    /**
     * Checks one claim against the saved approval, read again now.
     *
     * @param claim - What the admitted operation claims, or null when no operation is admitted
     * @param accesses - The workspace accesses an approved-folder grant must allow
     * @param snapshot - The generation a deferred read must still name on the approved path
     */
    async #consent(
        claim: ConnectorHostConsentClaim | null,
        accesses: readonly HostWorkspaceAccess[],
        snapshot?: HostFileSnapshot,
    ): Promise<void> {
        try {
            this.#active();
        } catch (cause: unknown) {
            throw new HostOperationError(
                ConnectorHostErrorCode.AdmissionDenied,
                'The paired host owner is closed or failed',
                true,
                { cause },
            );
        }
        let current: ConnectorHostLocalGrant | null;
        try {
            current = await ConnectorHostGrant.read(this.identity);
        } catch (cause: unknown) {
            throw new HostOperationError(
                ConnectorHostErrorCode.AdmissionDenied,
                'Local full computer approval could not be read',
                true,
                { cause },
            );
        }
        if (
            claim === null ||
            current === null ||
            !current.profile.enabled ||
            ConnectorHostCodec.encode(current) !== ConnectorHostCodec.encode(this.grant) ||
            current.journalId !== this.grant.journalId ||
            current.profile.grantId !== claim.grantId ||
            current.profile.grantRevision !== claim.grantRevision ||
            (claim.expiresAtMs !== null && claim.expiresAtMs <= BigInt(Date.now()))
        ) {
            throw new HostOperationError(
                ConnectorHostErrorCode.AdmissionDenied,
                'Full-computer consent changed or expired before the operation',
                true,
            );
        }
        if (current.folders) {
            for (const access of accesses) {
                await ConnectorFolderAccess.authorize(current.folders, access, snapshot);
            }
        }
        const tools: readonly ConnectorHostTool[] = current.profile.tools;
        if (!claim.tools.every((tool: ConnectorHostTool): boolean => tools.includes(tool))) {
            throw new HostOperationError(
                ConnectorHostErrorCode.AdmissionDenied,
                'This operation is not in the full computer approval on this computer. Approve the current tool list in /settings on that computer.',
                true,
            );
        }
    }
    async #inspect(): Promise<void> {
        let current: ConnectorHostLocalGrant | null;
        try {
            current = await ConnectorHostGrant.read(this.identity);
        } catch (caught: unknown) {
            await this.#retire(HostConsentCheck.Unreadable, caught);
            return;
        }
        if (current === null) {
            await this.#retire(HostConsentCheck.Removed, null);
        } else if (ConnectorHostCodec.encode(current) !== ConnectorHostCodec.encode(this.grant)) {
            await this.#retire(HostConsentCheck.Changed, null);
        }
    }
    /**
     * Stops admitting host work after the saved approval was removed, changed or could not be read.
     *
     * @remarks
     * Running processes end and the connection that published this owner closes. The connector then loads a new
     * owner from the saved approval and journal, which resumes only with verified consent and otherwise refuses with
     * its own explanation. The first retirement is logged with its cause, including the Windows storage check that
     * refused the read; later inspections stop.
     *
     * @param check - What the periodic consent check found
     * @param caught - What the read threw, or `null` when it returned
     */
    async #retire(check: HostConsentCheck, caught: unknown): Promise<void> {
        if (!this.#failed) {
            this.log?.record('host-consent-check-failed', {
                check,
                ...(caught === null ? {} : ConnectorConnectionLog.failure(caught)),
                ...(caught instanceof WindowsStateError && caught.diagnostic !== undefined
                    ? { storageCheck: caught.diagnostic }
                    : {}),
            });
        }
        this.#failed = true;
        clearInterval(this.#timer);
        this.#stop.abort();
        this.#stdio?.revoke();
        this.#linkClose?.();
        await this.#workspace?.[Symbol.asyncDispose]();
    }
    async #observeInspection(task: Promise<void>): Promise<void> {
        try {
            await task;
        } catch {
            this.#failed = true;
            this.#stop.abort();
            this.#stdio?.revoke();
            this.#linkClose?.();
        } finally {
            if (this.#inspection === task) {
                this.#inspection = null;
            }
        }
    }
    #active(): void {
        if (this.#closed || this.failed) {
            throw new Error('Paired host owner is unavailable');
        }
    }
    #binding(value: ConnectorHostPermit | ConnectorHostAcknowledgment, leaseId: string): void {
        this.#active();
        if (
            value.enrollmentId !== this.grant.enrollmentId ||
            value.journalId !== this.grant.journalId ||
            value.leaseId !== leaseId
        ) {
            throw new Error('Host operation changed its device or lease');
        }
    }
}
