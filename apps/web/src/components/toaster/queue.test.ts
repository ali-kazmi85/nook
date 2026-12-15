import { describe, expect, it } from 'vitest';
import {
  createToastEntry,
  DEFAULT_TOAST_DURATION,
  enqueueToast,
  MAX_VISIBLE_TOASTS,
  removeToast,
  type ToastEntry,
} from './queue';

const entry = (message: string, version = 0, options = {}) =>
  createToastEntry(message, options, version);

describe('createToastEntry', () => {
  it('defaults to a neutral tone with the neutral duration', () => {
    expect(entry('Link copied')).toEqual({
      id: 'neutral:Link copied',
      message: 'Link copied',
      tone: 'neutral',
      duration: DEFAULT_TOAST_DURATION.neutral,
      version: 0,
    });
  });

  it('keeps error toasts up longer than neutral ones', () => {
    const error = entry('Too many boards', 0, { tone: 'error' });
    expect(error.duration).toBe(DEFAULT_TOAST_DURATION.error);
    expect(DEFAULT_TOAST_DURATION.error).toBeGreaterThan(DEFAULT_TOAST_DURATION.neutral);
  });

  it('accepts a custom duration, or null to persist until dismissed', () => {
    expect(entry('a', 0, { duration: 1000 }).duration).toBe(1000);
    expect(entry('a', 0, { duration: null }).duration).toBeNull();
  });

  it('uses an explicit id when given', () => {
    expect(entry('a', 0, { id: 'read-only' }).id).toBe('read-only');
  });

  it('gives the same message in different tones different ids', () => {
    expect(entry('a').id).not.toBe(entry('a', 0, { tone: 'error' }).id);
  });
});

describe('enqueueToast', () => {
  it('stacks toasts oldest first', () => {
    const list = enqueueToast(enqueueToast([], entry('one')), entry('two'));
    expect(list.map((t) => t.message)).toEqual(['one', 'two']);
  });

  it(`keeps at most ${MAX_VISIBLE_TOASTS} toasts, dropping the oldest`, () => {
    let list: ToastEntry[] = [];
    for (const message of ['one', 'two', 'three', 'four'])
      list = enqueueToast(list, entry(message));
    expect(list.map((t) => t.message)).toEqual(['two', 'three', 'four']);
  });

  it('evicts the oldest neutral toast before any error', () => {
    let list: ToastEntry[] = [];
    list = enqueueToast(list, entry('err one', 0, { tone: 'error' }));
    list = enqueueToast(list, entry('note one'));
    list = enqueueToast(list, entry('note two'));
    list = enqueueToast(list, entry('note three'));
    expect(list.map((t) => t.message)).toEqual(['err one', 'note two', 'note three']);
  });

  it('evicts the oldest error only when every older toast is an error', () => {
    let list: ToastEntry[] = [];
    for (const message of ['err one', 'err two', 'err three']) {
      list = enqueueToast(list, entry(message, 0, { tone: 'error' }));
    }
    list = enqueueToast(list, entry('Link copied'));
    expect(list.map((t) => t.message)).toEqual(['err two', 'err three', 'Link copied']);
  });

  it('replaces a toast with the same id instead of stacking a duplicate', () => {
    let list = enqueueToast([], entry('Link copied', 1));
    list = enqueueToast(list, entry('other', 2));
    list = enqueueToast(list, entry('Link copied', 3));
    expect(list.map((t) => [t.message, t.version])).toEqual([
      ['other', 2],
      ['Link copied', 3],
    ]);
  });

  it('does not mutate the input', () => {
    const list = [entry('one')];
    enqueueToast(list, entry('two'));
    expect(list).toHaveLength(1);
  });
});

describe('removeToast', () => {
  it('removes the toast with the given id', () => {
    const list = enqueueToast(enqueueToast([], entry('one')), entry('two'));
    expect(removeToast(list, 'neutral:one').map((t) => t.message)).toEqual(['two']);
  });

  it('ignores unknown ids', () => {
    const list = [entry('one')];
    expect(removeToast(list, 'missing')).toEqual(list);
  });
});
