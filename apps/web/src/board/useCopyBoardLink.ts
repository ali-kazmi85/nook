import { useCallback } from 'react';
import { useToast } from '@/components/toaster';
import { boardPath } from '@/router';

/** Copies the board's full URL to the clipboard and says how that went in a toast. */
export function useCopyBoardLink(slug: string): () => Promise<void> {
  const toast = useToast();
  return useCallback(async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${boardPath(slug)}`);
      toast.show('Link copied');
    } catch {
      toast.show("Couldn't copy the link. Copy it from the address bar instead.", {
        tone: 'error',
      });
    }
  }, [slug, toast]);
}
