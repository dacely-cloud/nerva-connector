// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ConnectorHostErrorCode } from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { HostOperationError } from './HostOperationError.js';

/** The current approval excludes this path. Losing the approval itself aborts the whole request. */
export class HostFolderDenied extends HostOperationError {
    /** Public failures specific to one path. Other errors stop the whole observation. */
    public static pathCode(cause: unknown): ConnectorHostErrorCode | null {
        const code: ConnectorHostErrorCode = HostOperationError.code(cause);
        return cause instanceof HostFolderDenied ||
            code === ConnectorHostErrorCode.NotFound ||
            code === ConnectorHostErrorCode.PermissionDenied ||
            code === ConnectorHostErrorCode.NotDirectory ||
            code === ConnectorHostErrorCode.IsDirectory
            ? code
            : null;
    }
}
