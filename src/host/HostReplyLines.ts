// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/**
 * How many newline-delimited answers a waited process write can expect, so a caller that writes
 * several JSON-RPC requests at once receives all of their answers in one result.
 *
 * @remarks
 * A request is a complete input line holding a JSON object with a string `method` and an `id`;
 * notifications, responses, partial lines and non-JSON framing expect nothing. Every write still
 * expects at least one line, which is exactly the earlier single-line behaviour, so callers that
 * write one request at a time, and protocols that are not newline-delimited, are unchanged.
 */
export class HostReplyLines {
    /** Line feed, the delimiter of newline-delimited JSON-RPC. */
    static readonly #newline: number = 10;

    /** Answers the complete request lines in `input` expect; at least one. */
    public static expected(input: Buffer): number {
        let requests: number = 0;
        let start: number = 0;
        for (
            let end: number = input.indexOf(HostReplyLines.#newline);
            end !== -1;
            end = input.indexOf(HostReplyLines.#newline, start)
        ) {
            if (HostReplyLines.#request(input.subarray(start, end))) {
                requests += 1;
            }
            start = end + 1;
        }
        return Math.max(1, requests);
    }

    /** Whether `output` already holds `count` complete lines. */
    public static complete(output: Buffer, count: number): boolean {
        let found: number = 0;
        for (
            let index: number = output.indexOf(HostReplyLines.#newline);
            index !== -1;
            index = output.indexOf(HostReplyLines.#newline, index + 1)
        ) {
            found += 1;
            if (found >= count) {
                return true;
            }
        }
        return false;
    }

    static #request(line: Buffer): boolean {
        const text: string = line.toString('utf8').trim();
        if (!text.startsWith('{')) {
            return false;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            /** A line that is not JSON is not a request this count can answer for. */
            return false;
        }
        return (
            typeof parsed === 'object' &&
            parsed !== null &&
            !Array.isArray(parsed) &&
            'method' in parsed &&
            typeof parsed.method === 'string' &&
            'id' in parsed &&
            (typeof parsed.id === 'string' || typeof parsed.id === 'number')
        );
    }
}
