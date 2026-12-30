// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { Script } from 'node:vm';
import { parseSync, type ESTree, type ParseResult } from 'rolldown/utils';
import { expect, it } from 'vitest';
import { shareBundleStrings } from '../script/ConnectorBundleStrings.js';

it('reuses short unoccupied names across many different strings without capturing bindings', (): void => {
    const constants: string[] = Array.from(
        { length: 256 },
        (_item: undefined, index: number): string => '`repeated test string ' + String(index) + '`',
    );
    const list: string = constants.join(',');
    const source: string =
        '"use strict";const $=1,_=2,A=3,$0=4;((B,_0,AA)=>[$,_,A,$0,B,_0,AA,' +
        list +
        ',' +
        list +
        '])(5,6,7)';
    const compact: string = shareBundleStrings(source);
    expect(new Script(compact).runInNewContext()).toEqual(new Script(source).runInNewContext());
    expect(compact.startsWith('"use strict";')).toBe(true);
    const parsed: ParseResult = parseSync('test.mjs', compact, { astType: 'js' });
    const declaration: ESTree.Statement | undefined = parsed.program.body.at(1);
    if (declaration?.type !== 'VariableDeclaration') {
        throw new Error('Missing shared module constants');
    }
    expect(declaration.declarations).toHaveLength(constants.length);
    for (const { id } of declaration.declarations) {
        expect(id.end - id.start).toBeLessThanOrEqual(2);
    }
});

it('retains template semantics and identifier boundaries after exhausting the two-letter names', (): void => {
    const list: string = Array.from(
        { length: 2000 },
        (_item: undefined, index: number): string => '`one constant ' + String(index) + '`',
    ).join(',');
    const source: string =
        'function f(){return`one constant 0`}const tag=t=>t.raw[0];' +
        '[f(),tag`one constant 0`,delete `one constant 0`,`a${f()}`,' +
        list +
        ',' +
        list +
        ']';
    const compact: string = shareBundleStrings(source);
    expect(new Script(compact).runInNewContext()).toEqual(new Script(source).runInNewContext());
    expect(Buffer.byteLength(compact)).toBeLessThan(Buffer.byteLength(source));
});
