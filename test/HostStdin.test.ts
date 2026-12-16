// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { expect, it } from 'vitest';
import { HostStdin } from '../src/host/HostStdin.js';
import { HostStdinError, HostStdinFailure } from '../src/host/HostStdinError.js';
import { HostTurnQueue } from '../src/host/HostTurnQueue.js';

/** A stdin writer that keeps what it was given, in order, and can be made to fail. */
class RecordingWriter {
    /** Each written chunk with its end flag, in order. */
    public readonly writes: string[] = [];
    /** Thrown by the next write when set. */
    public failure: Error | null = null;

    /** Writes one admitted suffix. */
    public readonly write = (bytes: Buffer, end: boolean): Promise<void> => {
        if (this.failure !== null) {
            return Promise.reject(this.failure);
        }
        this.writes.push(bytes.toString('utf8') + (end ? '<end>' : ''));
        return Promise.resolve();
    };
}

/** The failure a synchronous refusal carries. */
function refusal(action: () => unknown): HostStdinFailure {
    try {
        action();
    } catch (caught: unknown) {
        if (caught instanceof HostStdinError) {
            return caught.failure;
        }
        throw caught;
    }
    throw new Error('Expected a stdin refusal');
}

it('writes each stdin byte exactly once by absolute offset', async (): Promise<void> => {
    const writer: RecordingWriter = new RecordingWriter();
    const stdin: HostStdin = new HostStdin(new HostTurnQueue(), writer.write);
    expect(await stdin.write(0n, Buffer.from('hello '), false)).toBe(6n);
    expect(await stdin.write(0n, Buffer.from('hello '), false)).toBe(6n);
    expect(await stdin.write(2n, Buffer.from('llo'), false)).toBe(6n);
    expect(await stdin.write(3n, Buffer.from('lo world'), false)).toBe(11n);
    expect(refusal((): unknown => stdin.write(12n, Buffer.from('x'), false))).toBe(
        HostStdinFailure.Gap,
    );
    expect(refusal((): unknown => stdin.write(-1n, Buffer.from('x'), false))).toBe(
        HostStdinFailure.Gap,
    );
    expect(refusal((): unknown => stdin.write(0n, Buffer.from('hello'), true))).toBe(
        HostStdinFailure.Conflict,
    );
    expect(await stdin.write(11n, Buffer.from('!\n'), true)).toBe(13n);
    expect(await stdin.write(11n, Buffer.from('!\n'), true)).toBe(13n);
    expect(await stdin.write(5n, Buffer.from(' world'), false)).toBe(13n);
    expect(refusal((): unknown => stdin.write(13n, Buffer.from('more'), false))).toBe(
        HostStdinFailure.Conflict,
    );
    expect(await stdin.write(12n, Buffer.from('\n'), false)).toBe(13n);
    expect(writer.writes).toEqual(['hello ', 'world', '!\n<end>']);
    expect(stdin.offset).toBe(13n);
});

it('admits overlapping writes in order before any of them is written', async (): Promise<void> => {
    const writer: RecordingWriter = new RecordingWriter();
    const stdin: HostStdin = new HostStdin(new HostTurnQueue(), writer.write);
    const first: Promise<bigint> = stdin.write(0n, Buffer.from('abc'), false);
    const duplicate: Promise<bigint> = stdin.write(1n, Buffer.from('bc'), false);
    const next: Promise<bigint> = stdin.write(3n, Buffer.from('def'), false);
    expect(stdin.offset).toBe(0n);
    expect(await Promise.all([first, duplicate, next])).toEqual([3n, 3n, 6n]);
    expect(writer.writes).toEqual(['abc', 'def']);
});

it('refuses every later byte after a failed write, and reports a closed stdin as closed', async (): Promise<void> => {
    const broken: RecordingWriter = new RecordingWriter();
    const stdin: HostStdin = new HostStdin(new HostTurnQueue(), broken.write);
    broken.failure = new Error('pipe failed');
    await expect(stdin.write(0n, Buffer.from('lost'), false)).rejects.toMatchObject({
        failure: HostStdinFailure.Broken,
    });
    broken.failure = null;
    expect(refusal((): unknown => stdin.write(4n, Buffer.from('next'), false))).toBe(
        HostStdinFailure.Broken,
    );
    expect(stdin.offset).toBe(0n);

    const ended: RecordingWriter = new RecordingWriter();
    const closed: HostStdin = new HostStdin(new HostTurnQueue(), ended.write);
    ended.failure = new HostStdinError(HostStdinFailure.Closed, 'The process ended');
    await expect(closed.write(0n, Buffer.from('late'), false)).rejects.toMatchObject({
        failure: HostStdinFailure.Closed,
    });
    expect(refusal((): unknown => closed.write(4n, Buffer.from('later'), false))).toBe(
        HostStdinFailure.Closed,
    );
});
