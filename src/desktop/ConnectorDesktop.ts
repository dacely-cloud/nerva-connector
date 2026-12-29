// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { FolderOperation } from '../runtime/ConnectorFolderAccess.js';
import { createHash } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { HostMcpWireLines } from '../host/HostMcpWireLines.js';
import { ConnectorDesktopDisplay } from './ConnectorDesktopDisplay.js';
import { ConnectorClient } from '../runtime/ConnectorClient.js';
import { ConnectorClientState } from '../runtime/ConnectorClientState.js';
import { ConnectorLinkFailure } from 'nerva-connector-protocol/protocol/ConnectorLink.js';
import { ConnectorDisconnect } from '../runtime/ConnectorDisconnect.js';
import { ConnectorFailure } from '../cli/ConnectorFailure.js';
import { desktopDetails } from './ConnectorDesktopDetails.js';
import { desktopFailure } from './ConnectorDesktopFailure.js';
import {
    ConnectorStartupStage,
    type ConnectorStartupObserver,
    type ConnectorStartupProgress,
} from '../runtime/ConnectorStartup.js';
import {
    ConnectorPairClient,
    ConnectorPairEventKind,
    ConnectorPairIntent,
    type ConnectorPairCompleted,
    type ConnectorPairEvent,
    type ConnectorPairWaiting,
} from '../runtime/ConnectorPairClient.js';
import {
    DesktopAction,
    DesktopState,
    desktopCommand,
    DesktopFrameBytes,
    type DesktopCommand,
    type DesktopMcp,
    type DesktopControl,
    type DesktopEnable,
    type DesktopFolders,
    type DesktopSetup,
    type DesktopMcpResult,
    McpFailure,
    type DesktopStatus,
} from './ConnectorDesktopProtocol.js';
import { ConnectorDesktopSettings } from './ConnectorDesktopSettings.js';

/** One inherited pipe pair owns one foreground connection. There is no listening socket or remote control endpoint. */
export class ConnectorDesktop {
    readonly #settings: ConnectorDesktopSettings;
    readonly #display: ConnectorDesktopDisplay;
    readonly #signal: AbortSignal;
    #client: ConnectorClient | null = null;
    #check: AbortController | null = null;
    #checking: Promise<void> | null = null;
    #mcp: DesktopMcpResult | null = null;
    #state: DesktopState = DesktopState.Paused;
    #waiting: ConnectorPairWaiting | null = null;
    #error: string | null = null;
    #session: AbortController | null = null;
    #task: Promise<void> | null = null;

    private constructor(directory: string, output: Writable, signal: AbortSignal) {
        this.#settings = new ConnectorDesktopSettings(directory);
        this.#display = new ConnectorDesktopDisplay(output, signal, (): DesktopStatus =>
            this.#status(),
        );
        this.#signal = signal;
    }

    /** Idle startup is read-only. Losing the shell cancels pairing, logout and all owned computer operations. */
    public static async run(
        input: Readable,
        output: Writable,
        signal: AbortSignal,
        directory: string,
    ): Promise<void> {
        const owner: AbortController = new AbortController();
        const close: () => void = (): void => {
            owner.abort();
            input.destroy();
        };
        signal.throwIfAborted();
        signal.addEventListener('abort', close, { once: true });
        output.once('error', close);
        output.once('close', close);
        let session: ConnectorDesktop | null = null;
        try {
            session = new ConnectorDesktop(directory, output, owner.signal);
            await session.#reload();
            session.#display.publish();
            for await (const line of HostMcpWireLines.read(input, DesktopFrameBytes)) {
                if (owner.signal.aborted) {
                    break;
                }
                await session.#command(line);
            }
        } catch (caught: unknown) {
            if (!owner.signal.aborted) {
                throw caught;
            }
        } finally {
            close();
            signal.removeEventListener('abort', close);
            output.off('close', close);
            if (session !== null) {
                session.#display[Symbol.dispose]();
                await session.#checking;
                await session.#stop();
            }
            output.off('error', close);
        }
    }

    async #reload(failure: string | null = null): Promise<void> {
        try {
            await this.#settings.load(this.#signal);
            this.#error = failure;
        } catch (caught: unknown) {
            this.#state = DesktopState.Error;
            this.#error = desktopFailure(
                caught,
                failure ?? 'Unable to verify the saved Connector settings and device.',
                null,
                'Loading saved Connector settings',
            );
        }
    }

    async #command(line: string): Promise<void> {
        let command: DesktopCommand;
        try {
            command = desktopCommand(line);
        } catch {
            this.#error =
                'Invalid Connector request. Check the computer name and absolute task folder.';
            this.#display.publish();
            return;
        }
        const action: DesktopCommand['action'] = command.action;
        if (action === DesktopAction.Status) {
            this.#display.publish();
            return;
        }
        if (this.#check) {
            this.#check.abort();
            await this.#checking;
            this.#check = null;
            this.#checking = null;
        }
        if (command.action === DesktopAction.Mcp) {
            if (command.operation === 'check') {
                this.#check = new AbortController();
                this.#checking = this.#catalog(
                    command,
                    AbortSignal.any([this.#signal, this.#check.signal]),
                );
            } else {
                await this.#catalog(command, this.#signal);
            }
            return;
        }
        this.#mcp = null;
        await this.#control(command);
    }

    async #catalog(command: DesktopMcp, signal: AbortSignal): Promise<void> {
        const result: DesktopMcpResult =
            this.#state === DesktopState.Online || this.#state === DesktopState.Paused
                ? await this.#settings.mcp(command, this.#state === DesktopState.Paused, signal)
                : {
                      requestId: command.requestId,
                      revision: '',
                      servers: [],
                      error: McpFailure.Access,
                  };
        if (signal.aborted) {
            return;
        }
        let running: readonly string[] = [];
        if (this.#client && !result.error) {
            try {
                running = await this.#client.runningServers();
            } catch {
                /* A catalog edit can race a refresh. */
            }
        }
        if (signal.aborted) {
            return;
        }
        this.#mcp = running.length ? { ...result, running } : result;
        this.#display.publish();
    }

    async #control(
        command: DesktopControl | DesktopSetup | DesktopEnable | DesktopFolders,
    ): Promise<void> {
        const action: DesktopCommand['action'] = command.action;
        this.#error = null;
        try {
            switch (command.action) {
                case DesktopAction.Setup:
                    if (this.#state !== DesktopState.Paused) {
                        this.#error = 'Pause the Connector before saving settings.';
                    } else if (this.#settings.enabled && command.folder !== this.#settings.folder) {
                        this.#error = 'Turn off computer access before changing the task folder.';
                    } else {
                        await this.#settings.setup(command, this.#signal);
                    }
                    break;
                case DesktopAction.Connect:
                case DesktopAction.Renew:
                    if (action === DesktopAction.Renew && this.#state !== DesktopState.Expired) {
                        this.#error = 'Only an expired code can be renewed.';
                        break;
                    }
                    if (this.#active()) {
                        break;
                    }
                    await this.#stop();
                    this.#start(action);
                    return;
                case DesktopAction.Pause:
                    await this.#stop();
                    await this.#reload();
                    break;
                case DesktopAction.Logout:
                    await this.#stop();
                    this.#start(action);
                    return;
                case DesktopAction.Folders:
                    if (
                        command.environmentId !== this.#settings.environmentId ||
                        command.folder !== this.#settings.folder ||
                        (command.operation === FolderOperation.Start
                            ? this.#settings.enabled || this.#state !== DesktopState.Online
                            : (this.#state !== DesktopState.Online &&
                                  this.#state !== DesktopState.Paused) ||
                              this.#settings.folderAccess?.revision !== command.revision)
                    ) {
                        this.#error = 'Review the current device and shared folders again.';
                        break;
                    }
                    await this.#changeAccess(command);
                    return;
                case DesktopAction.Enable:
                case DesktopAction.Disable: {
                    if (
                        command.action === DesktopAction.Enable &&
                        (this.#state !== DesktopState.Online ||
                            command.environmentId !== this.#settings.environmentId ||
                            command.folder !== this.#settings.folder ||
                            (command.revision === undefined
                                ? this.#settings.enabled
                                : this.#settings.folderAccess?.revision !== command.revision))
                    ) {
                        this.#error =
                            'Review the current online computer and its task folder before enabling access.';
                        break;
                    }
                    await this.#changeAccess(
                        command.action === DesktopAction.Enable ? command : null,
                    );
                    return;
                }
            }
        } catch (caught: unknown) {
            const fallback: string =
                action === DesktopAction.Setup
                    ? 'Could not save settings. Choose a writable folder outside the Connector installation without symbolic links.'
                    : action === DesktopAction.Folders
                      ? 'Could not save folder access. Choose distinct local folders outside Connector storage without links. Check the folder still exists, then resume Connector.'
                      : 'Could not change computer access. Check the saved device and try again.';
            await this.#reload(
                desktopFailure(
                    caught,
                    fallback,
                    null,
                    action === DesktopAction.Setup
                        ? 'Saving Connector settings'
                        : 'Changing computer access',
                ),
            );
        }
        this.#display.publish();
    }

    async #changeAccess(review: DesktopEnable | DesktopFolders | null): Promise<void> {
        const resume: boolean = this.#active();
        await this.#stop();
        await this.#settings.access(review, this.#signal);
        if (resume) {
            this.#start(DesktopAction.Connect);
        } else {
            this.#display.publish();
        }
    }
    #active(): boolean {
        return (
            this.#state === DesktopState.Online ||
            this.#state === DesktopState.Connecting ||
            this.#state === DesktopState.Reconnecting ||
            this.#state === DesktopState.Pairing
        );
    }

    /** Stop and join the session before allowing any signed grant to be edited. */
    async #stop(): Promise<void> {
        this.#session?.abort();
        await this.#task;
        this.#task = null;
        this.#session = null;
        this.#waiting = null;
        this.#state = DesktopState.Paused;
    }

    #start(action: DesktopCommand['action']): void {
        this.#signal.throwIfAborted();
        this.#session = new AbortController();
        this.#state = DesktopState.Connecting;
        this.#display.publish();
        this.#task = this.#run(action, AbortSignal.any([this.#session.signal, this.#signal]));
    }

    async #run(action: DesktopCommand['action'], signal: AbortSignal): Promise<void> {
        let stage: ConnectorStartupStage | null = null;
        let status: number | undefined;
        let network: string = '';
        let operation: string =
            action === DesktopAction.Logout
                ? 'Unlinking this computer'
                : 'Preparing private storage';
        const update = (event: ConnectorStartupProgress): void => {
            if (
                signal.aborted ||
                event.stage === ConnectorStartupStage.Stopped ||
                event.stage === ConnectorStartupStage.Closing
            ) {
                return;
            }
            if (event.stage === ConnectorStartupStage.Retry) {
                const reason: string =
                    event.disconnect === undefined
                        ? ConnectorFailure.retrying(stage, status ?? null).detail
                        : ConnectorFailure.dropped(event.disconnect).detail;
                const response: string =
                    event.linkFailure !== undefined &&
                    Object.values(ConnectorLinkFailure).includes(event.linkFailure)
                        ? 'Link response ' + event.linkFailure
                        : '';
                this.#error = [
                    desktopFailure(null, reason, stage, operation, status),
                    event.disconnect !== undefined &&
                    Object.values(ConnectorDisconnect).includes(event.disconnect)
                        ? 'Connection closed (' + event.disconnect + ')'
                        : '',
                    response,
                    network,
                ]
                    .filter(Boolean)
                    .join('\n')
                    .slice(0, 2000);
                this.#display.publish();
                return;
            }
            if (
                event.stage === ConnectorStartupStage.Ready ||
                event.stage === ConnectorStartupStage.Approval
            ) {
                this.#error = null;
            }
            status = event.httpStatus;
            network = '';
            stage = event.stage;
        };
        const progress: ConnectorStartupObserver = Object.assign(update, {
            socketFailure: (error: Error): void => {
                network = desktopDetails(error);
            },
        });
        let failure: string =
            action === DesktopAction.Logout
                ? 'Unlinking could not be confirmed. Reconnect and try again.'
                : 'Connector could not prepare private storage. Check your home and task folder permissions, then try again.';
        try {
            if (action === DesktopAction.Logout) {
                await this.#settings.logout(signal);
                this.#display.reset();
                this.#state = DesktopState.Paused;
                this.#display.publish();
                return;
            }
            const file: string = await this.#settings.prepare(signal);
            operation = 'Pairing this computer';
            failure = 'Connection failed. Try connecting this computer again.';
            let runtime: ConnectorPairCompleted | null = null;
            await ConnectorPairClient.run(
                file,
                signal,
                (event: ConnectorPairEvent): void => {
                    if (signal.aborted) {
                        return;
                    }
                    if (event.state !== ConnectorPairEventKind.Reconnecting) {
                        this.#error = null;
                    }
                    switch (event.state) {
                        case ConnectorPairEventKind.Paired:
                            runtime = event;
                            this.#waiting = null;
                            this.#state = DesktopState.Connecting;
                            break;
                        case ConnectorPairEventKind.Waiting:
                            this.#waiting = event;
                            this.#state = DesktopState.Pairing;
                            break;
                        case ConnectorPairEventKind.Reconnecting:
                            this.#state =
                                this.#waiting === null
                                    ? DesktopState.Reconnecting
                                    : DesktopState.Pairing;
                            break;
                        default:
                            this.#waiting = null;
                            this.#state = event.state;
                            break;
                    }
                    this.#display.publish();
                },
                action === DesktopAction.Renew
                    ? ConnectorPairIntent.RenewExpired
                    : ConnectorPairIntent.Resume,
                progress,
            );
            signal.throwIfAborted();
            if (runtime === null) {
                throw new Error('Missing paired device');
            }
            stage = null;
            operation = 'Starting the paired device';
            failure = 'Connector could not start the paired device. Try connecting again.';
            await this.#serve(runtime, signal, progress);
        } catch (caught: unknown) {
            if (!signal.aborted && this.#active()) {
                this.#waiting = null;
                this.#state = DesktopState.Error;
                this.#error = [desktopFailure(caught, failure, stage, operation, status), network]
                    .filter(Boolean)
                    .join('\n')
                    .slice(0, 2000);
                this.#display.publish();
            }
        }
    }

    async #serve(
        runtime: ConnectorPairCompleted,
        signal: AbortSignal,
        progress: ConnectorStartupObserver,
    ): Promise<void> {
        await using client: ConnectorClient = await ConnectorClient.load(
            runtime.configurationFile,
            (state: ConnectorClientState): void => {
                if (signal.aborted || state === ConnectorClientState.Stopped) {
                    return;
                }
                if (state === ConnectorClientState.Authenticated) {
                    this.#error = null;
                }
                this.#state =
                    state === ConnectorClientState.Authenticated
                        ? DesktopState.Online
                        : state === ConnectorClientState.Revoked
                          ? DesktopState.Revoked
                          : state === ConnectorClientState.Connecting &&
                              this.#state === DesktopState.Connecting
                            ? DesktopState.Connecting
                            : DesktopState.Reconnecting;
                this.#display.publish();
            },
            progress,
            signal,
            this.#display.feed,
            null,
            runtime,
        );
        this.#settings.connected(client.identity, client.hostGrant);
        this.#client = client;
        try {
            await client.run(signal);
        } finally {
            this.#client = null;
        }
    }

    #status(): DesktopStatus {
        return {
            state: this.#state,
            name: this.#settings.name,
            folder: this.#settings.folder,
            environmentId: this.#settings.environmentId,
            enabled: this.#settings.enabled,
            ...(this.#settings.folderAccess ? { folderAccess: this.#settings.folderAccess } : {}),
            code: this.#waiting?.code ?? null,
            expiresAtMs: this.#waiting?.expiresAtMs.toString() ?? null,
            ...(this.#state === DesktopState.Pairing && this.#waiting !== null
                ? {
                      pairingFingerprint: createHash('sha256')
                          .update(this.#waiting.linkId + '\n' + this.#waiting.publicKey)
                          .digest('hex'),
                  }
                : {}),
            error: this.#error,
            ...(this.#mcp !== null &&
            (this.#state === DesktopState.Paused || this.#state === DesktopState.Online)
                ? { mcp: this.#mcp }
                : {}),
        };
    }
}
