/** The modifier shown in shortcut hints: ⌘ on Apple devices, Ctrl+ elsewhere. */
export function commandKey(): string {
  return /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl+';
}
