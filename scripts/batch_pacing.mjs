import {mkdir, open, readFile, rename, unlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import {join} from 'node:path';
import timers from 'node:timers/promises';

const MIN_INTERVAL_MS = 60_000;
const MAX_ATTEMPTS = 20;
const MAX_TIMER_MS = 2_147_483_647;

export function validatePacing(pacing, paperCount) {
  if (pacing == null && paperCount === 1) {
    return {roundId:null, intervalMs:MIN_INTERVAL_MS, maxAttempts:1, resumeAfterPause:false};
  }
  const {roundId, intervalMs, maxAttempts, resumeAfterPause = false} = pacing ?? {};
  if (typeof roundId !== 'string' || !/^[a-z\d][a-z\d_-]{0,79}$/i.test(roundId)
      || !Number.isInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_TIMER_MS
      || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS
      || typeof resumeAfterPause !== 'boolean') {
    throw new TypeError('Confirm the batch first. Supply pacing with a roundId, intervalMs >= 60000, and maxAttempts from 1 to 20.');
  }
  return {roundId, intervalMs, maxAttempts, resumeAfterPause};
}

export async function readJson(path, missing) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return missing;
    throw error;
  }
}

export async function writeJson(path, value) {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', {mode:0o600});
  await rename(temporary, path);
}

// DOI redirects and PDF hosts can belong to the same publisher. Pace one lane
// per local user, even when separate TaskSpaces or run directories are used.
export async function withBatchPacing(policy, work) {
  const directory = join(os.homedir(), '.cache', 'ego-literature-download');
  const lockPath = join(directory, 'batch-pacing.lock');
  const statePath = join(directory, 'batch-pacing.json');
  await mkdir(directory, {recursive:true, mode:0o700});
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Another Ego batch holds the pacing lock. Check that command before continuing.');
    throw error;
  }
  try {
    await lock.writeFile(JSON.stringify({pid:process.pid, acquired_ms:Date.now()}) + '\n');
    const state = await readJson(statePath, {rounds:{}, lastFinishedMs:0, lastIntervalMs:MIN_INTERVAL_MS});
    if (!state.rounds || !Number.isFinite(state.lastFinishedMs) || !Number.isFinite(state.lastIntervalMs)) {
      throw new Error('The batch pacing record is invalid. Inspect it before continuing.');
    }
    const save = () => writeJson(statePath, state);
    const {roundId, intervalMs, maxAttempts, resumeAfterPause} = policy;
    const existing = roundId && Object.hasOwn(state.rounds, roundId) ? state.rounds[roundId] : null;
    if (existing && (intervalMs !== existing.intervalMs || maxAttempts !== existing.maxAttempts)) {
      throw new Error('This round already has a confirmed pace. Use its original limits or obtain approval for a new round.');
    }
    if (state.inFlight) {
      state.hold ??= {reason:'interrupted_attempt', roundId:state.inFlight.roundId};
      state.lastFinishedMs = Date.now();
      state.inFlight = null;
      await save();
    }
    if (state.hold && (!resumeAfterPause || !roundId || existing)) {
      throw new Error(`Batch paused (${state.hold.reason}). Inspect the affected access, then use a new user-confirmed round with resumeAfterPause.`);
    }
    const round = existing ?? {intervalMs, maxAttempts, attempts:0};
    return await work({
      get remaining() { return maxAttempts - round.attempts; },
      get report() { return {round_id:roundId, interval_ms:intervalMs, max_attempts:maxAttempts, attempts:round.attempts}; },
      hold(reason) { state.hold = {reason, roundId}; },
      async attempt(startPaper) {
        if (round.attempts >= maxAttempts) throw new Error('Confirmed round limit reached');
        const nextStart = state.lastFinishedMs + Math.max(intervalMs, state.lastIntervalMs);
        for (let wait = nextStart - Date.now(); wait > 0; wait = nextStart - Date.now()) {
          await timers.setTimeout(Math.min(wait, MAX_TIMER_MS));
        }
        state.hold = null;
        state.inFlight = {roundId};
        state.lastIntervalMs = intervalMs;
        round.attempts++;
        if (roundId) state.rounds[roundId] = round;
        await save();
        try { return await startPaper(); }
        finally {
          state.lastFinishedMs = Date.now();
          state.inFlight = null;
          await save();
        }
      },
    });
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
