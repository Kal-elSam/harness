// Entry for `node --test test/core-hook-t0/`: Node 22 resolves a directory argument as a module path, so this index
// loads every T0 test file into one run. The same files also run alone (node --test test/core-hook-t0/NAME.test.js).
import './d2-d6.test.js';
import './identity.test.js';
import './schema-credit.test.js';
import './hook.test.js';
