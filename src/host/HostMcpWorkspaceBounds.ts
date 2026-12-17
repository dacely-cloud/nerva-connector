// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** Transport-specific chunk bounds preserve the same file and process semantics across stdio and paired delivery. */
export interface HostMcpWorkspaceBounds {
    readonly maximumChunkBytes: number;
    readonly defaultChunkBytes: number;
    /** Default reply window for a write that waits for output. Explicit maximumBytes keeps the ordinary bound. */
    readonly waitedOutputChunkBytes?: number;
    /**
     * Largest explicit `maximumBytes` of one process read or waited write, as a connector reporting
     * `process-output-wide` accepts; {@link maximumChunkBytes} when absent.
     */
    readonly maximumOutputBytes?: number;
    /** Larger signed replies are only available for generation-checked file reads. */
    readonly maximumSnapshotBytes?: number;
    readonly maximumDirectoryEntries: number;
    /** Paired envelopes may use base64 for text whose JSON escaping is larger than the byte representation. */
    readonly compactEncodedBytes?: boolean;
}
