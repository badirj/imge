import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Runs before any test file. Bun loads modules once for all files, so the data directory must be set before
// the first import of src/config.ts, whichever file comes first: tests never write to the real ~/.imge.
process.env.IMGE_HOME = mkdtempSync(join(tmpdir(), 'imge-test-'));
process.env.IMGE_NO_OPEN = '1';
