// Child process for the concurrency test: waits for a common start time, then runs one core snapshot refresh.
import { pathToFileURL } from 'node:url';
const [moduleUrl, homeDir, projectRoot, startAt, trigger] = process.argv.slice(2);
const { refreshReviewerSnapshot } = await import(moduleUrl);
while (Date.now() < Number(startAt)) { /* spin until the shared start time so the writers really overlap */ }
const result = await refreshReviewerSnapshot(homeDir, projectRoot, { trigger, lockWaitMs: 8000 });
console.log(JSON.stringify({ action: result.action, error: result.error ?? null }));
void pathToFileURL;
