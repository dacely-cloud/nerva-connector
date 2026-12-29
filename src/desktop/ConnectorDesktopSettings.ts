// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    ConnectorFolderAccess,
    FolderOperation,
    type ApprovedFolder,
} from '../runtime/ConnectorFolderAccess.js';
import { dirname, join } from 'node:path';
import { ProtectedFiles } from '../local/ProtectedFiles.js';
import type { ConnectorClientIdentity } from '../runtime/ConnectorClientConfiguration.js';
import { ConnectorCloudConfiguration } from '../runtime/ConnectorCloudConfiguration.js';
import { ConnectorHostGrant } from '../runtime/ConnectorHostGrant.js';
import type { ConnectorHostLocalGrant } from '../runtime/ConnectorHostGrantTypes.js';
import { ConnectorMcpCatalog } from '../runtime/ConnectorMcpCatalog.js';
import { ConnectorDesktopMcp } from './ConnectorDesktopMcp.js';
import { ConnectorLogout } from '../runtime/ConnectorLogout.js';
import {
    ConnectorDirectoryPurpose,
    ConnectorPrivateDirectory,
} from '../runtime/ConnectorPrivateDirectory.js';
import { ConnectorSetupCodec } from '../runtime/ConnectorSetupCodec.js';
import type {
    ConnectorSetupProfile,
    ConnectorSetupPreferences,
} from '../runtime/ConnectorSetupProfile.js';
import { ConnectorSetupStore } from '../runtime/ConnectorSetupStore.js';
import {
    DesktopAction,
    McpFailure,
    type DesktopMcp,
    type DesktopMcpResult,
    type DesktopEnable,
    type DesktopFolders,
    type DesktopFolderAccess,
    type DesktopSetup,
} from './ConnectorDesktopProtocol.js';

/** Only the device authenticated by this session can receive its full-computer approval. */
interface DesktopEnrollment {
    readonly environmentId: string;
    readonly enrollmentId: string;
    readonly publicKey: string;
    readonly directory: string | null;
    readonly folderGrantId?: string;
    readonly folderAccess?: DesktopFolderAccess;
}

/** Preferences are separate from signed grants. Reading an unconfigured machine creates nothing. */
export class ConnectorDesktopSettings {
    readonly #mcp: ConnectorDesktopMcp = new ConnectorDesktopMcp();
    #profile: ConnectorSetupProfile | null = null;
    #device: DesktopEnrollment | null = null;
    readonly #defaults: ConnectorSetupPreferences = ConnectorSetupCodec.defaults();

    public constructor(public readonly directory: string) {}

    public get name(): string {
        return this.#profile?.name ?? this.#defaults.name;
    }

    public get folder(): string {
        return (
            this.#device?.directory ??
            this.#profile?.tasksDirectory ??
            this.#defaults.tasksDirectory
        );
    }

    public get environmentId(): string | null {
        return this.#device?.environmentId ?? null;
    }

    public get folderAccess(): DesktopFolderAccess | undefined {
        return this.#device?.folderAccess;
    }
    public get enabled(): boolean {
        return this.#device?.directory != null;
    }

    /** A persisted approval can be inspected and turned off even if the network is down. */
    public async load(signal: AbortSignal): Promise<void> {
        this.#profile = await ConnectorSetupStore.load(this.directory);
        this.#device = (await ProtectedFiles.exists(join(this.directory, 'pairing.json')))
            ? await ConnectorCloudConfiguration.inspect(
                  this.directory,
                  signal,
                  async (identity: ConnectorClientIdentity): Promise<DesktopEnrollment> => {
                      const grant: ConnectorHostLocalGrant | null =
                          await ConnectorHostGrant.read(identity);
                      return ConnectorDesktopSettings.#binding(identity, grant);
                  },
              )
            : null;
    }

    /** Save only the two fields reviewed locally, preserving CLI settings and the exact revision. */
    public async setup(command: DesktopSetup, signal: AbortSignal): Promise<void> {
        if (this.#device !== null && command.name !== this.name) {
            throw new Error('The paired device name cannot change');
        }
        this.#profile = await ConnectorSetupStore.save(
            this.directory,
            {
                ...(this.#profile ?? this.#defaults),
                name: command.name,
                tasksDirectory: command.folder,
            },
            this.#profile?.revision ?? 0n,
            signal,
        );
    }

    /** A successor pairing file is already committed in signed logout history and must stay immutable. */
    public async prepare(signal: AbortSignal): Promise<string> {
        if (this.#profile === null && this.#device === null) {
            await this.setup(
                { action: DesktopAction.Setup, name: this.name, folder: this.folder },
                signal,
            );
        }
        const file: string = await ConnectorCloudConfiguration.prepare(this.directory, signal);
        if (
            this.#profile !== null &&
            this.#device === null &&
            file === join(this.directory, 'pairing.json')
        ) {
            await ConnectorSetupStore.applyPairingName(file, this.name, signal);
        }
        return file;
    }

    /** Record a verified runtime binding without retaining its key handle. */
    public connected(
        identity: ConnectorClientIdentity,
        grant: ConnectorHostLocalGrant | null,
    ): void {
        this.#device = ConnectorDesktopSettings.#binding(identity, grant);
    }

    /** Resolve the signed grant again for each edit. Never take the workspace path from the view. */
    public async mcp(
        request: DesktopMcp,
        paused: boolean,
        signal: AbortSignal,
    ): Promise<DesktopMcpResult> {
        const expected: DesktopEnrollment | null = this.#device;
        const denied: DesktopMcpResult = {
            requestId: request.requestId,
            revision: '',
            servers: [],
            error: McpFailure.Access,
        };
        if (
            expected === null ||
            expected.environmentId !== request.environmentId ||
            expected.folderAccess !== undefined ||
            expected.directory !== request.folder
        ) {
            return denied;
        }
        try {
            return (
                (await ConnectorCloudConfiguration.inspect(
                    this.directory,
                    signal,
                    async (identity: ConnectorClientIdentity): Promise<DesktopMcpResult> => {
                        const directory: string = dirname(identity.settings.privateKeyFile);
                        // An online client already holds this lease for the entire session.
                        await using lease: ConnectorPrivateDirectory | null = paused
                            ? await ConnectorPrivateDirectory.open(
                                  directory,
                                  ConnectorDirectoryPurpose.Runtime,
                              )
                            : null;
                        await ConnectorLogout.requireActive(lease?.directory ?? directory);
                        ConnectorDesktopSettings.#requireDevice(identity, expected);
                        const grant: ConnectorHostLocalGrant | null =
                            await ConnectorHostGrant.read(identity);
                        if (
                            grant?.profile.enabled !== true ||
                            grant.folders !== undefined ||
                            !grant.journalInitialized ||
                            grant.profile.directory !== expected.directory
                        ) {
                            return denied;
                        }
                        return await this.#mcp.apply(
                            ConnectorMcpCatalog.at(grant.profile.directory),
                            request,
                            signal,
                        );
                    },
                )) ?? denied
            );
        } catch {
            return { ...denied, error: McpFailure.Storage };
        }
    }

    static #requireDevice(identity: ConnectorClientIdentity, expected: DesktopEnrollment): void {
        if (
            identity.settings.enrollmentId !== expected.enrollmentId ||
            identity.settings.environmentId !== expected.environmentId ||
            identity.publicKey !== expected.publicKey
        ) {
            throw new Error('Device changed during review');
        }
    }

    /** Match the local review against the grant the installer is about to replace under its lock. */
    static #reviewedEnable(
        expected: DesktopEnrollment,
        review: DesktopEnable,
        grant: ConnectorHostLocalGrant | null,
    ): boolean {
        if (review.revision === undefined) {
            return expected.directory === null && !grant?.profile.enabled;
        }
        return (
            expected.folderAccess?.revision === review.revision &&
            grant?.folders !== undefined &&
            grant.profile.enabled &&
            grant.profile.grantId === expected.folderGrantId &&
            grant.profile.grantRevision.toString() === review.revision &&
            grant.profile.directory === review.folder
        );
    }

    /** Recheck the device after joining the runtime. No preferences or stale IPC can approve another enrollment. */
    public async access(
        review: DesktopEnable | DesktopFolders | null,
        signal: AbortSignal,
    ): Promise<void> {
        const expected: DesktopEnrollment | null = this.#device;
        if (
            expected === null ||
            (review !== null &&
                (review.environmentId !== expected.environmentId || review.folder !== this.folder))
        ) {
            throw new Error('No matching paired device');
        }
        const updated: DesktopEnrollment | null = await ConnectorCloudConfiguration.inspect(
            this.directory,
            signal,
            async (identity: ConnectorClientIdentity): Promise<DesktopEnrollment> => {
                const directory: string = dirname(identity.settings.privateKeyFile);
                await using owner: ConnectorPrivateDirectory = await ConnectorPrivateDirectory.open(
                    directory,
                    ConnectorDirectoryPurpose.Runtime,
                );
                await ConnectorLogout.requireActive(owner.directory);
                ConnectorDesktopSettings.#requireDevice(identity, expected);
                let updated: ConnectorHostLocalGrant | null = null;
                if (review === null) {
                    const grant: ConnectorHostLocalGrant | null =
                        await ConnectorHostGrant.read(identity);
                    if (grant?.profile.enabled === true) {
                        await ConnectorHostGrant.install(
                            identity,
                            grant.profile.directory,
                            false,
                            signal,
                        );
                    }
                } else {
                    const profile: ConnectorSetupProfile | null = await ConnectorSetupStore.load(
                        this.directory,
                    );
                    if (
                        (profile?.revision ?? 0n) !== (this.#profile?.revision ?? 0n) ||
                        (profile !== null && profile.tasksDirectory !== review.folder)
                    ) {
                        throw new Error('Task folder changed during review');
                    }
                    if (profile === null) {
                        await this.setup(
                            { action: DesktopAction.Setup, name: this.name, folder: review.folder },
                            signal,
                        );
                    }
                    let folders: readonly ApprovedFolder[] | undefined;
                    if (review.action === DesktopAction.Folders) {
                        const grant: ConnectorHostLocalGrant | null =
                            await ConnectorHostGrant.read(identity);
                        if (
                            review.operation === FolderOperation.Start
                                ? grant?.profile.enabled
                                : !grant?.folders ||
                                  grant.profile.grantRevision.toString() !== review.revision ||
                                  grant.profile.directory !== review.folder
                        ) {
                            throw new Error('Folder approval changed');
                        }
                        folders = await ConnectorFolderAccess.change(
                            review.folder,
                            this.directory,
                            grant?.folders,
                            review,
                        );
                    }
                    updated = await ConnectorHostGrant.install(
                        identity,
                        review.folder,
                        true,
                        signal,
                        review.folder,
                        folders,
                        review.action === DesktopAction.Enable
                            ? (current: ConnectorHostLocalGrant | null): boolean =>
                                  ConnectorDesktopSettings.#reviewedEnable(
                                      expected,
                                      review,
                                      current,
                                  )
                            : undefined,
                    );
                }
                return ConnectorDesktopSettings.#binding(identity, updated);
            },
        );
        if (updated === null) {
            throw new Error('Device is no longer paired');
        }
        this.#device = updated;
    }

    /** Only a confirmed server revocation retires the saved identity. */
    public async logout(signal: AbortSignal): Promise<void> {
        const file: string = await ConnectorCloudConfiguration.prepare(this.directory, signal);
        await ConnectorLogout.run(file, signal);
        this.#device = null;
    }

    static #binding(
        identity: ConnectorClientIdentity,
        grant: ConnectorHostLocalGrant | null,
    ): DesktopEnrollment {
        return {
            environmentId: identity.settings.environmentId,
            enrollmentId: identity.settings.enrollmentId,
            publicKey: identity.publicKey,
            directory: grant?.profile.enabled === true ? grant.profile.directory : null,
            ...(grant?.folders
                ? {
                      folderGrantId: grant.profile.grantId,
                      folderAccess: {
                          revision: grant.profile.grantRevision.toString(),
                          roots: grant.folders.map(({ path, writable }: ApprovedFolder) => ({
                              path,
                              writable,
                          })),
                      },
                  }
                : {}),
        };
    }
}
