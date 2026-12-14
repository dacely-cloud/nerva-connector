// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { desktopDetails } from './ConnectorDesktopDetails.js';
import { ConnectorLinkFailure } from 'nerva-connector-protocol/protocol/ConnectorLink.js';
import { ConnectorInstallationConflict } from '../runtime/ConnectorCloudConfiguration.js';
import { ConnectorHistoryMigrationError } from '../runtime/ConnectorHistoryMigration.js';
import { ConnectorLaneFailure } from '../runtime/ConnectorLaneFailure.js';
import { ConnectorLoggedOut } from '../runtime/ConnectorLogout.js';
import {
    ConnectorPairBindingError,
    ConnectorPairRejected,
} from '../runtime/ConnectorPairClient.js';
import { ConnectorPrivateDirectory } from '../runtime/ConnectorPrivateDirectory.js';
import { ConnectorStartupStage } from '../runtime/ConnectorStartup.js';
import { WindowsStateError, WindowsStateFailure } from '../windows/WindowsStateProtocol.js';

/** Map only local stages and typed failures. Never forward system paths, server text or key material through the pipe. */
export function desktopFailure(
    error: unknown,
    fallback: string,
    stage: ConnectorStartupStage | null = null,
    operation: string = 'Starting Connector',
    status?: number,
): string {
    const title: string = friendlyFailure(error, fallback, stage);
    const http: string =
        status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599
            ? ' · HTTP ' + String(status)
            : '';
    const details: string = desktopDetails(error);
    return [title, (stage ?? operation) + http, details].filter(Boolean).join('\n').slice(0, 2000);
}

function friendlyFailure(
    error: unknown,
    fallback: string,
    stage: ConnectorStartupStage | null,
): string {
    if (ConnectorPrivateDirectory.isBusy(error)) {
        return 'Nerva Connector is already running for this device. Close the other Connector window or stop its background service, then try again.';
    }
    if (error instanceof WindowsStateError) {
        switch (error.failure) {
            case WindowsStateFailure.Untrusted:
                return 'Windows could not verify private Connector storage. Check the permissions for this Windows account.';
            case WindowsStateFailure.Migration:
                return 'An older Connector installation needs to be migrated. Keep the original device files and contact support.';
            case WindowsStateFailure.HelperMissing:
            case WindowsStateFailure.HelperUntrusted:
                return 'The Windows storage helper is missing or could not be verified. Repair the desktop installation.';
            case WindowsStateFailure.Unavailable:
            case WindowsStateFailure.Stopped:
                return 'The Windows storage helper stopped or could not start. Reopen the desktop app and try again.';
            case WindowsStateFailure.Unsupported:
                return 'This Windows installation or file system does not support the required private storage operations.';
            default:
                return 'Windows could not access private Connector data. Check disk space and permissions for this account.';
        }
    }
    if (error instanceof ConnectorInstallationConflict) {
        return 'Connector found unexpected files in its storage folder. Keep the original device files and contact support before reinstalling.';
    }
    if (error instanceof ConnectorHistoryMigrationError) {
        return 'Connector could not verify the saved history migration. Preserve the original files and contact support.';
    }
    if (error instanceof ConnectorLoggedOut) {
        return 'This device was unlinked. Reopen Connector to pair it again.';
    }
    if (error instanceof ConnectorPairBindingError) {
        return 'The account link no longer matches this computer. Check the saved device in your account.';
    }
    if (error instanceof ConnectorPairRejected) {
        switch (error.failure) {
            case ConnectorLinkFailure.Conflict:
                return 'The pairing request conflicts with an existing device link. Check the saved device in your account.';
            case ConnectorLinkFailure.Expired:
                return 'The pairing request expired. Reconnect to check the current code.';
            default:
                return 'The server rejected the pairing request. Check the computer date and time, then reconnect.';
        }
    }
    if (error instanceof ConnectorLaneFailure || stage === ConnectorStartupStage.LocalSecurity) {
        return 'Connector could not load computer access. Check your saved approval and task folder, then reconnect.';
    }
    if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOSPC' || error.code === 'EDQUOT')
    ) {
        return 'Connector ran out of storage. Free some disk space and try again.';
    }
    switch (stage) {
        case ConnectorStartupStage.Configuration:
            return 'Connector could not verify the saved configuration. Check the original installation and device files.';
        case ConnectorStartupStage.Identity:
            return 'Connector could not verify the device identity. Check the original device files and account permissions.';
        case ConnectorStartupStage.PairingState:
            return 'Connector could not verify the saved pairing history. Keep the original device files and contact support.';
        case ConnectorStartupStage.Saving:
            return 'Connector could not save or verify the device link. Check disk space and permissions, then reconnect.';
        case ConnectorStartupStage.Approval:
            return 'Pairing timed out while waiting for approval. Reconnect to check the current code.';
        case ConnectorStartupStage.Retry:
            return 'The pairing service requested a delay. Wait a moment and reconnect.';
        case ConnectorStartupStage.Verification:
            return 'Connector could not verify the signed pairing response. Check the computer date and time, then reconnect.';
        case ConnectorStartupStage.Tls:
            return 'Connector could not verify the secure connection. Check the computer date, time and network settings.';
        case ConnectorStartupStage.Rejected:
            return 'The server refused the connection. Check your network settings and try again.';
        case ConnectorStartupStage.Dns:
        case ConnectorStartupStage.Tcp:
        case ConnectorStartupStage.Upgrade:
        case ConnectorStartupStage.PairingRequest:
        case ConnectorStartupStage.PairingStatus:
            return 'Connector could not reach the service. Check your network connection and try again.';
        case ConnectorStartupStage.Authentication:
        case ConnectorStartupStage.Proof:
        case ConnectorStartupStage.Confirmation:
            return 'Connector could not authenticate this computer. Check the computer date and time, then reconnect.';
        default:
            return fallback;
    }
}
