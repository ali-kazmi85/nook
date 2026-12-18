import { z } from 'zod';

// Import this module before any other from this package, for its side effect: zod
// then never generates parsers with `new Function`. The web app's CSP has no
// `'unsafe-eval'` (#24), and zod decides this, and probes for eval (which a strict CSP
// reports as a violation even though zod catches it), as each schema is created.
z.config({ jitless: true });
