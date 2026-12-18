/** How long a download's blob URL stays valid: long enough for the browser to start saving. */
const REVOKE_AFTER_MS = 60_000;

/** Saves `blob` as a file named `name`, through a short-lived blob URL. */
export function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
  }
}
