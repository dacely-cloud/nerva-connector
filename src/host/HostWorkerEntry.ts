// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** Paired hosts import the router. Native subprocess launches run the worker's normal entry point. */
export { HostMcpPool } from './HostMcpPool.js';
if (import.meta.main) {
    await import('./HostProcessWorker.ts');
}
