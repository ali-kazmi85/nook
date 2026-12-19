import { docOfClient } from '@nook/shared/test-fixtures';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { lackedBy } from './serverLacks';

/** A doc of client 1 whose text gets `parts` inserted one after another. */
function typed(...parts: string[]) {
  const doc = docOfClient(1);
  const states = parts.map((part) => {
    doc.getText('t').insert(doc.getText('t').length, part);
    return Y.encodeStateVector(doc);
  });
  return { doc, states, update: Y.encodeStateAsUpdate(doc) };
}

const applied = (...updates: Uint8Array[]) => {
  const doc = docOfClient(9);
  for (const update of updates) Y.applyUpdate(doc, update);
  return doc.getText('t').toString();
};

describe('lackedBy', () => {
  it('keeps only the structs past the peer clocks, cutting inside a merged struct', () => {
    const { states, update } = typed('abc', 'def');
    const peer = Y.encodeStateAsUpdate(typed('abc').doc);
    const lacked = lackedBy(update, states[0] ?? new Uint8Array());
    expect(lacked).not.toBeNull();
    expect(Y.parseUpdateMeta(lacked ?? new Uint8Array()).from.get(1)).toBe(3);
    expect(applied(peer, lacked ?? new Uint8Array())).toBe('abcdef');
  });

  it('is null when the peer holds every struct and there are no deletions', () => {
    const { states, update } = typed('abc', 'def');
    expect(lackedBy(update, states[1] ?? new Uint8Array())).toBeNull();
  });

  it('keeps the deletions even when the peer holds every struct', () => {
    const { doc } = typed('abcdef');
    const held = Y.encodeStateVector(doc);
    doc.getText('t').delete(1, 2);
    const lacked = lackedBy(Y.encodeStateAsUpdate(doc), held);
    expect(lacked).not.toBeNull();
    expect(applied(Y.encodeStateAsUpdate(typed('abcdef').doc), lacked ?? new Uint8Array())).toBe(
      'adef',
    );
  });

  it('keeps everything for a peer that holds nothing, and other clients past their clocks', () => {
    const { update } = typed('abc');
    expect(applied(lackedBy(update, Y.encodeStateVector(new Y.Doc())) ?? new Uint8Array())).toBe(
      'abc',
    );
    const ahead = docOfClient(2);
    ahead.getText('t').insert(0, 'zzzzzz');
    // Clocks of other clients don't cover client 1's; clocks past client 1's do.
    expect(lackedBy(update, Y.encodeStateVector(ahead))).not.toBeNull();
    const far = new Map([[1, 1_000]]);
    expect(lackedBy(update, Y.encodeStateVector(far))).toBeNull();
  });
});
