import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { useToast } from './context';
import { ToastProvider } from './ToastProvider';

function Probe() {
  const toast = useToast();
  return createElement('span', null, typeof toast.show);
}

describe('useToast', () => {
  it('throws outside a ToastProvider', () => {
    expect(() => renderToString(createElement(Probe))).toThrow(/inside <ToastProvider>/);
  });

  it('returns the toast API inside a ToastProvider', () => {
    const html = renderToString(createElement(ToastProvider, null, createElement(Probe)));
    expect(html).toContain('<span>function</span>');
    expect(html).toContain('aria-label="Notifications"');
    expect(html).toContain('aria-live="polite"');
  });
});
