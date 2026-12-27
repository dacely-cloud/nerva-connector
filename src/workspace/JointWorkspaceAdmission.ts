// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { ConnectorJointAdmission } from '../runtime/ConnectorJointAdmission.js';
import type { ConnectorClientIdentity } from '../runtime/ConnectorClientConfiguration.js';
import type { ConnectorFilePermit } from 'nerva-connector-protocol/protocol/ConnectorFileJobs.js';
import type { ConnectorFileDownloadPermit } from 'nerva-connector-protocol/protocol/ConnectorFileDownload.js';
import { ConnectorFilesCodec } from 'nerva-connector-protocol/protocol/ConnectorFilesCodec.js';
import { ConnectorFileAction } from 'nerva-connector-protocol/protocol/ConnectorFileTypes.js';
import { ConnectorFileMode } from 'nerva-connector-protocol/protocol/ConnectorFiles.js';
import {
    ConnectorAuthorizationKind,
    type ConnectorAuthorization,
} from 'nerva-connector-protocol/protocol/ConnectorAuthorization.js';
import type {
    ExecutionPermit,
    ExecutionRootGrant,
    ExecutionProgramGrant,
} from 'nerva-connector-protocol/execution/ExecutionJobs.js';
import { ExecutionWorkspaceAccess } from 'nerva-connector-protocol/execution/ExecutionTypes.js';
import type {
    ConnectorFileWorkspaceSource,
    ConnectorExecutionWorkspaceSource,
} from './ConnectorWorkspaceSource.js';
import type {
    JointWorkspaceDescriptor,
    JointWorkspaceBinding,
} from 'nerva-connector-protocol/workspace/JointWorkspaceBinding.js';
import { JointWorkspaceProof } from 'nerva-connector-protocol/workspace/JointWorkspaceProof.js';
import type { JointWorkspaceDelivery } from './JointWorkspaceDelivery.js';
import { SigningKey } from '../identity/SigningKey.js';

/** Fresh effects use the same opened capabilities that produced the installed, currently accepted metadata. */
export class JointWorkspaceAdmission implements ConnectorJointAdmission {
    readonly #bindings: ReadonlyMap<string, JointWorkspaceDescriptor>;

    /**
     * Borrow the installed workspace capabilities for admission checks.
     *
     * @param identity - Connector identity that published the workspace.
     * @param files - Owner of the original file root capabilities.
     * @param commands - Owner of the original execution grants.
     * @param delivery - Tracks durable acceptance under the current lease.
     * @param bindings - Retained associations between file roots and execution grants.
     */
    public constructor(
        public readonly identity: ConnectorClientIdentity,
        public readonly files: ConnectorFileWorkspaceSource,
        public readonly commands: ConnectorExecutionWorkspaceSource,
        public readonly delivery: JointWorkspaceDelivery,
        bindings: readonly JointWorkspaceDescriptor[],
    ) {
        if (bindings.length === 0 || bindings.length > 128) {
            throw new Error('Explicit bounded joint admission bindings required');
        }
        this.#bindings = new Map(
            bindings.map(
                (value: JointWorkspaceDescriptor): readonly [string, JointWorkspaceDescriptor] => [
                    JointWorkspaceProof.bindingSha256(value.binding),
                    value,
                ],
            ),
        );
    }

    /**
     * Verify a file operation against the accepted binding and its access mode.
     *
     * @param permit - Original authorization, file policy and root for the job.
     * @param download - Current transfer lease for the same job, direction and transfer identifier.
     */
    public file(
        permit: ConnectorFilePermit,
        download?: ConnectorFileDownloadPermit,
    ): Promise<void> {
        return Promise.try((): void => {
            const binding: JointWorkspaceBinding = this.#binding(
                permit.authorization,
                download?.leaseId ?? permit.leaseId,
            );
            if (
                (download !== undefined &&
                    ((permit.request.action !== ConnectorFileAction.Read &&
                        permit.request.action !== ConnectorFileAction.Receive) ||
                        (permit.request.action === ConnectorFileAction.Receive
                            ? permit.request.write.size !== download.request.write?.size ||
                              permit.request.write.sha256 !== download.request.write?.sha256
                            : download.request.write !== undefined) ||
                        permit.request.downloadId !== download.transferId ||
                        permit.jobId !== download.jobId)) ||
                permit.request.rootId !== binding.fileRootId ||
                permit.request.policySha256 !== binding.filePolicySha256 ||
                (ConnectorFilesCodec.isMutation(permit.request.action) &&
                    binding.access !== ConnectorFileMode.ReadWrite)
            ) {
                throw new Error(
                    'Fresh joint file authority does not match its installed workspace',
                );
            }
        });
    }

    /** This authorizes only a fresh start under the fixed local program/root grants; signed cancellation is a separate original-only path. */
    public execution(permit: ExecutionPermit): Promise<void> {
        return Promise.try((): void => {
            const binding: JointWorkspaceBinding = this.#binding(
                permit.authorization,
                permit.leaseId,
            );
            const program: ExecutionProgramGrant | undefined = this.commands.profile.programs.find(
                (value: ExecutionProgramGrant): boolean => value.id === permit.request.programId,
            );
            if (
                permit.request.rootId !== binding.executionRootId ||
                permit.request.policySha256 !== binding.executionPolicySha256 ||
                program === undefined ||
                !program.rootIds.includes(binding.executionRootId)
            ) {
                throw new Error(
                    'Fresh joint command authority does not match its installed workspace',
                );
            }
        });
    }

    #binding(authorization: ConnectorAuthorization, leaseId: string): JointWorkspaceBinding {
        this.delivery.assertLease(leaseId);
        if (
            authorization.kind !== ConnectorAuthorizationKind.Joint ||
            !JointWorkspaceProof.verify(
                SigningKey,
                {
                    authorityId: this.identity.authority.authorityId,
                    environmentId: this.identity.settings.environmentId,
                    enrollmentId: this.identity.settings.enrollmentId,
                    devicePublicKey: this.identity.publicKey,
                },
                authorization.binding,
            )
        ) {
            throw new Error('Fresh joint descriptor proof denied');
        }
        const binding: JointWorkspaceBinding = authorization.binding.binding;
        const original: JointWorkspaceDescriptor | undefined = this.#bindings.get(
            JointWorkspaceProof.bindingSha256(binding),
        );
        const access: ExecutionWorkspaceAccess =
            binding.access === ConnectorFileMode.ReadOnly
                ? ExecutionWorkspaceAccess.ReadOnly
                : ExecutionWorkspaceAccess.ReadWrite;
        const root: ExecutionRootGrant | undefined = this.commands.profile.roots.find(
            (value: ExecutionRootGrant): boolean => value.id === binding.executionRootId,
        );
        if (
            original === undefined ||
            binding.fileJournalId !== this.files.journalId ||
            binding.executionJournals.first !== this.commands.journals.first ||
            binding.executionJournals.second !== this.commands.journals.second ||
            binding.filePolicySha256 !== this.files.profile.policySha256 ||
            binding.executionPolicySha256 !== this.commands.profile.policySha256 ||
            binding.executionPolicySha256 !== this.commands.policy.policySha256 ||
            binding.access !== this.files.profile.mode ||
            !this.files.profile.roots.includes(binding.fileRootId) ||
            root === undefined ||
            root.access !== access
        ) {
            throw new Error('Fresh joint capabilities changed after their physical capture');
        }
        return binding;
    }
}
