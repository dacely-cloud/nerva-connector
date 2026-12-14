// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { Readable, Writable } from 'node:stream';
import { HostMcpWireLines } from '../host/HostMcpWireLines.js';
import { ConnectorDesktopDisplay } from './ConnectorDesktopDisplay.js';
import { ConnectorClient } from '../runtime/ConnectorClient.js';
import { ConnectorClientState } from '../runtime/ConnectorClientState.js';
import { ConnectorPrivateDirectory } from '../runtime/ConnectorPrivateDirectory.js';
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
    type DesktopStatus,
} from './ConnectorDesktopProtocol.js';
import { ConnectorDesktopSettings } from './ConnectorDesktopSettings.js';

/** One inherited pipe pair owns one foreground connection. There is no listening socket or remote control endpoint. */
export class ConnectorDesktop {
    readonly #settings: ConnectorDesktopSettings;
    readonly #display: ConnectorDesktopDisplay;
    readonly #signal: AbortSignal;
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
                await session.#stop();
            }
            output.off('error', close);
        }
    }

    static #message(error: unknown, fallback: string): string {
        return ConnectorPrivateDirectory.isBusy(error)
            ? 'Nerva Connector is already running for this device. Close the other Connector window or stop its background service, then try again.'
            : fallback;
    }

    async #reload(failure: string | null = null): Promise<void> {
        try {
            await this.#settings.load(this.#signal);
            this.#error = failure;
        } catch (caught: unknown) {
            this.#state = DesktopState.Error;
            this.#error = ConnectorDesktop.#message(
                caught,
                failure ?? 'Unable to verify the saved Connector settings and device.',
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
                case DesktopAction.Enable:
                case DesktopAction.Disable: {
                    if (
                        command.action === DesktopAction.Enable &&
                        (this.#state !== DesktopState.Online ||
                            this.#settings.enabled ||
                            command.environmentId !== this.#settings.environmentId ||
                            command.folder !== this.#settings.folder)
                    ) {
                        this.#error =
                            'Review the current online computer and its task folder before enabling access.';
                        break;
                    }
                    const resume: boolean = this.#active();
                    await this.#stop();
                    await this.#settings.access(
                        command.action === DesktopAction.Enable ? command : null,
                        this.#signal,
                    );
                    if (resume) {
                        this.#start(DesktopAction.Connect);
                        return;
                    }
                    break;
                }
            }
        } catch (caught: unknown) {
            const fallback: string =
                action === DesktopAction.Setup
                    ? 'Could not save settings. Choose a writable folder outside the Connector installation without symbolic links.'
                    : 'Could not change computer access. Check the saved device and try again.';
            await this.#reload(ConnectorDesktop.#message(caught, fallback));
        }
        this.#display.publish();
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
            failure = 'Connection failed. Check your network connection and try again.';
            let runtime: ConnectorPairCompleted | null = null;
            await ConnectorPairClient.run(
                file,
                signal,
                (event: ConnectorPairEvent): void => {
                    if (signal.aborted) {
                        return;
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
            );
            signal.throwIfAborted();
            if (runtime === null) {
                throw new Error('Missing paired device');
            }
            await this.#serve(runtime, signal);
        } catch (caught: unknown) {
            if (!signal.aborted && this.#active()) {
                this.#waiting = null;
                this.#state = DesktopState.Error;
                this.#error = ConnectorDesktop.#message(caught, failure);
                this.#display.publish();
            }
        }
    }

    async #serve(runtime: ConnectorPairCompleted, signal: AbortSignal): Promise<void> {
        await using client: ConnectorClient = await ConnectorClient.load(
            runtime.configurationFile,
            (state: ConnectorClientState): void => {
                if (signal.aborted || state === ConnectorClientState.Stopped) {
                    return;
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
            undefined,
            signal,
            this.#display.feed,
            null,
            runtime,
        );
        this.#settings.connected(client.identity, client.hostDirectory);
        await client.run(signal);
    }

    #status(): DesktopStatus {
        return {
            state: this.#state,
            name: this.#settings.name,
            folder: this.#settings.folder,
            environmentId: this.#settings.environmentId,
            enabled: this.#settings.enabled,
            code: this.#waiting?.code ?? null,
            expiresAtMs: this.#waiting?.expiresAtMs.toString() ?? null,
            error: this.#error,
        };
    }
}
