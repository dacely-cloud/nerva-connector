// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { parseSync, Visitor, type ESTree, type ParseResult } from 'rolldown/utils';

/** Repeated constant expressions can share an immutable module binding. */
interface LiteralGroup {
    readonly source: string;
    readonly offsets: number[];
}

/** The original expression and the binding which replaces it at a particular source offset. */
interface Replacement {
    readonly offset: number;
    readonly length: number;
    readonly name: string;
}

/** Starting with uppercase, underscore or dollar excludes every reserved word in modules. */
const initial = '$_ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const following: string = initial + 'abcdefghijklmnopqrstuvwxyz0123456789';

/** Enumerate identifiers in increasing byte length. The caller filters all names used by the program. */
function bindingName(index: number): string {
    let remaining: number = index;
    let suffix: string = '';
    while (remaining >= initial.length) {
        remaining -= initial.length;
        suffix = following.charAt(remaining % following.length) + suffix;
        remaining = Math.floor(remaining / following.length);
    }
    return initial.charAt(remaining) + suffix;
}

/** Keep identifiers separate from adjacent words, Unicode code units and escaped identifiers. */
function padding(code: string, index: number): string {
    return /[A-Za-z0-9_$\\\u0080-\uffff]/u.test(code.charAt(index)) ? ' ' : '';
}

/**
 * Share string constants after bundling. The emitted application stays a single native ESM
 * module with its original licenses, code paths and external imports on every platform.
 *
 * @remarks
 * Rolldown renders most string expressions as untagged templates. Only these expressions
 * are interchangeable with constants. Ordinary quoted strings can be directives, property
 * names or import specifiers. Preserve the initial directives. Tags observe template
 * identity, raw text and substitutions. Delete forbids a bare binding as its operand.
 */
export function shareBundleStrings(code: string): string {
    const parsed: ParseResult = parseSync('connector.mjs', code, { astType: 'js' });
    if (parsed.errors.length !== 0) {
        throw new Error('Unable to parse the connector application bundle');
    }
    let insertion: number = 0;
    for (const statement of parsed.program.body) {
        if (statement.type !== 'ExpressionStatement' || typeof statement.directive !== 'string') {
            break;
        }
        insertion = statement.end;
    }
    const names: Set<string> = new Set();
    const protectedTemplates: WeakSet<ESTree.TemplateLiteral> = new WeakSet();
    const groups: Map<string, LiteralGroup> = new Map();
    const visitor: Visitor = new Visitor({
        Identifier(node: ESTree.BindingIdentifier): void {
            names.add(node.name);
        },
        TaggedTemplateExpression(node: ESTree.TaggedTemplateExpression): void {
            protectedTemplates.add(node.quasi);
        },
        UnaryExpression(node: ESTree.UnaryExpression): void {
            if (node.operator !== 'delete') {
                return;
            }
            let operand: ESTree.Expression = node.argument;
            while (operand.type === 'ParenthesizedExpression') {
                operand = operand.expression;
            }
            if (operand.type === 'TemplateLiteral') {
                protectedTemplates.add(operand);
            }
        },
        TemplateLiteral(node: ESTree.TemplateLiteral): void {
            if (node.expressions.length !== 0 || protectedTemplates.has(node)) {
                return;
            }
            const source: string = code.slice(node.start, node.end);
            const group: LiteralGroup | undefined = groups.get(source);
            if (group === undefined) {
                groups.set(source, { source, offsets: [node.start] });
            } else {
                group.offsets.push(node.start);
            }
        },
    });
    visitor.visit(parsed.program);
    const ranked: LiteralGroup[] = [...groups.values()].sort(
        (a: LiteralGroup, b: LiteralGroup): number => b.offsets.length - a.offsets.length,
    );
    const bindings: string[] = [];
    const changes: Replacement[] = [];
    let sequence: number = 0;
    for (const { source, offsets } of ranked) {
        if (offsets.length === 1) {
            break;
        }
        let name: string = bindingName(sequence);
        while (names.has(name)) {
            name = bindingName(++sequence);
        }
        const binding: string = name + '=' + source;
        let saved: number = offsets.length * (Buffer.byteLength(source) - name.length);
        for (const offset of offsets) {
            saved -=
                padding(code, offset - 1).length + padding(code, offset + source.length).length;
        }
        if (saved <= Buffer.byteLength(binding) + 1) {
            continue;
        }
        sequence++;
        bindings.push(binding);
        for (const offset of offsets) {
            changes.push({ offset, length: source.length, name });
        }
    }
    if (bindings.length === 0) {
        return code;
    }
    changes.sort((a: Replacement, b: Replacement): number => a.offset - b.offset);
    const separator: string = insertion === 0 || code[insertion - 1] === ';' ? '' : ';';
    const parts: string[] = [
        code.slice(0, insertion),
        separator,
        'const ',
        bindings.join(','),
        ';',
    ];
    let start: number = insertion;
    for (const { offset, length, name } of changes) {
        parts.push(
            code.slice(start, offset),
            padding(code, offset - 1),
            name,
            padding(code, offset + length),
        );
        start = offset + length;
    }
    parts.push(code.slice(start));
    const compact: string = parts.join('');
    return Buffer.byteLength(compact) < Buffer.byteLength(code) ? compact : code;
}
