// Run an approved batch one paper at a time, including article and PDF access.
import {mkdir, open} from 'node:fs/promises';
import {isAbsolute, join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {readJson, validatePacing, withBatchPacing, writeJson} from './batch_pacing.mjs';
import {captureViewer} from './capture_viewer.mjs';
import {assertDownloadsPageCompatible, readDownloadRecords} from './collect_downloads.mjs';
import {persistCandidate} from './persist_candidate.mjs';

export const DOWNLOAD_CONTROL = 'loc=role:button[name="Download"]';
export const VIEW_PDF = 'loc=css:a[aria-label="View PDF. Opens in a new window."]';
const USER_CONTROL = /Control of this task space is with the user/;
const ALREADY_PAGE = /already page (p\d+)/;
const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const BLANK = new Set(['', 'about:blank', 'chrome://newtab/', 'chrome://new-tab-page/']);
// States whose Pages are left open so a rerun continues where the user or agent acted.
const RESUMABLE = new Set(['human_verification_required', 'needs_agent', 'paused_user_control', 'skipped_halted']);
const CHALLENGE_GRACE_MS = 12_000;

// Runs inside the Page and returns only structured evidence.
export function inspectInPage() {
  const meta = name => document.querySelector(`meta[name="${name}" i]`)?.content?.trim() || null;
  const text = `${document.title} ${(document.body?.innerText ?? '').slice(0, 3000)}`;
  const responseStatus = performance.getEntriesByType('navigation')[0]?.responseStatus;
  const rateLimit = responseStatus === 429 ? 'http_429'
    : /\bCPE00002\b/i.test(text) ? 'CPE00002'
    : /too many requests|there was a problem providing the content you requested|account (?:is |has been )?locked|ip address (?:is |has been )?blocked/i.test(text)
      ? 'publisher_access_warning' : null;
  return {
    title: meta('citation_title') || meta('dc.title')
      || document.querySelector('h1')?.innerText?.trim() || document.title || null,
    doi: meta('citation_doi') || meta('prism.doi') || meta('dc.identifier') || null,
    rate_limit: rateLimit,
    challenge: /verify you are human|are you a robot|just a moment|checking your browser|人机验证/i.test(text)
      || !!document.querySelector('iframe[src*="challenges.cloudflare.com"], .cf-turnstile, #challenge-form'),
    view_pdf: !!document.querySelector('a[aria-label="View PDF. Opens in a new window."]'),
    stamp_href: document.querySelector('a[href*="/stamp/stamp.jsp"]')?.href || null,
    pdf_url: meta('citation_pdf_url'),
  };
}

const routeOf = info => info?.view_pdf ? 'view_pdf' : info?.stamp_href ? 'stamp'
  : info?.pdf_url ? 'pdf_url' : null;
const text = error => String(error?.message ?? error);
const safe = error => text(error).replace(/https?:\/\/\S+/g, '[url]').split('\n')[0].slice(0, 200);
const safeUrl = value => { try { const u = new URL(value); return u.origin + u.pathname; } catch { return null; } };

class Paused extends Error {}
class RateLimited extends Error {}
function guard(error) {
  if (USER_CONTROL.test(text(error))) throw new Paused();
  if (error instanceof RateLimited) throw error;
  if (/\bCPE00002\b/i.test(text(error))) throw new RateLimited('CPE00002');
  if (error?.status === 429 || /\bHTTP\s+429\b|\b429\s+Too Many Requests\b/i.test(text(error))) {
    throw new RateLimited('http_429');
  }
}

function validate(papers) {
  if (!Array.isArray(papers) || !papers.length) throw new TypeError('papers must be a nonempty list');
  const keys = new Set();
  for (const p of papers) {
    if (!KEY.test(p?.key ?? '') || p.key.endsWith('.')) throw new TypeError('paper keys must be portable file names');
    if (keys.has(p.key.toLowerCase())) throw new TypeError('paper keys must be unique');
    keys.add(p.key.toLowerCase());
    const doi = typeof p.doi === 'string' && /^10\.\d{4,9}\/\S+$/.test(p.doi.trim());
    const url = /^https:\/\//.test(p.url ?? '') && typeof p.title === 'string' && p.title.trim();
    if (!doi && !url) throw new TypeError(`${p.key}: DOI, or https article url with title, required`);
  }
}

async function hasPdfEnvelope(path) {
  const handle = await open(path, 'r');
  try {
    const header = Buffer.alloc(5);
    await handle.read(header, 0, header.length, 0);
    if (header.toString() !== '%PDF-') return false;
    const {size} = await handle.stat();
    const tail = Buffer.alloc(Math.min(size, 2048));
    await handle.read(tail, 0, tail.length, size - tail.length);
    return tail.includes('%%EOF');
  } finally { await handle.close(); }
}

// runDir holds papers.json ([{key, doi|url, title?}]) and receives status.json,
// plan.json (whole-pool matcher input), candidates/ and recovered/. Rerunning
// skips saved papers and resumes Pages left for the user or agent; `only`
// limits a rerun to the listed keys.
export async function runBatch(task, runDir, {
  concurrency = 1, pacing = null, only = null, ...options
} = {}) {
  if (!isAbsolute(runDir)) throw new TypeError('runDir must be absolute');
  if (concurrency !== 1) throw new TypeError('Ego batch downloads allow one active paper at a time');
  if (only !== null && !Array.isArray(only)) throw new TypeError('only must be a list of paper keys');
  const papers = await readJson(join(runDir, 'papers.json'), null);
  validate(papers);
  const policy = validatePacing(pacing, papers.length);
  return withBatchPacing(policy, pacer => runPacedBatch(task, runDir, papers, pacer, {only, ...options}));
}

async function runPacedBatch(task, runDir, papers, pacer, {
  articleTimeoutMs = 30_000, viewerTimeoutMs = 90_000, idleTimeoutMs = 45_000,
  only, log = line => console.log(JSON.stringify(line)), readRecords = readDownloadRecords,
}) {
  const statusPath = join(runDir, 'status.json');
  const status = await readJson(statusPath, {papers:{}, recovered:[], runs:[]});
  await mkdir(join(runDir, 'candidates'), {recursive:true});
  const started = Date.now(), runId = `batch-${started}`;
  const saveStatus = () => writeJson(statusPath, status);
  let halted = null;

  const claimed = new Set();
  async function freshPage() {
    for (const page of await task.pages()) {
      if (claimed.has(page.label) || !BLANK.has(await page.url().catch(() => null))) continue;
      claimed.add(page.label);
      return page;
    }
    const page = await task.newPage();
    claimed.add(page.label);
    return page;
  }

  async function existing(label) {
    if (!label) return null;
    try { const page = task.page(label); await page.url(); claimed.add(label); return page; }
    catch (error) { guard(error); return null; }
  }

  async function navigate(page, url) {
    try {
      const response = await page.goto(url, {timeout:articleTimeoutMs, waitUntil:'domcontentloaded'});
      if (response?.status === 429) throw new RateLimited('http_429');
      return null;
    } catch (error) { guard(error); return safe(error); }
  }

  async function inspect(page) {
    let info;
    try { info = await page.evaluate(inspectInPage); }
    catch (error) { guard(error); return null; }
    if (info?.rate_limit) throw new RateLimited(info.rate_limit);
    return info;
  }

  function stop(reason) {
    halted = reason;
    pacer.hold(reason);
  }

  // Poll probe() until ready, the deadline passes, or a challenge outlasts its grace.
  async function waitFor(probe, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let challengeSince = null;
    for (;;) {
      const observed = await probe();
      if (observed.ready) return observed;
      challengeSince = observed.info?.challenge ? challengeSince ?? Date.now() : null;
      if (Date.now() >= deadline || (challengeSince && Date.now() - challengeSince > CHALLENGE_GRACE_MS)) {
        return observed;
      }
      await pause(500);
    }
  }

  async function openViewer(page, info, record) {
    if (info.route !== 'view_pdf') {
      const viewer = await freshPage();
      record.viewer_page = viewer.label;
      return {viewer, navigationError:await navigate(viewer, info.route === 'stamp' ? info.stamp_href : info.pdf_url)};
    }
    const before = new Set((await task.tabs()).map(tab => tab.targetId));
    let label = null;
    try { label = (await page.click(VIEW_PDF, {label:'Open article PDF'}))?.popups?.[0]?.label ?? null; }
    catch (error) {
      guard(error);
      // The runtime can register the popup and still throw "already page pN".
      label = text(error).match(ALREADY_PAGE)?.[1] ?? null;
      if (!label) throw error;
    }
    for (let i = 0; !label && i < 20; i++) {
      const added = (await task.tabs()).filter(tab => !before.has(tab.targetId));
      if (added.length > 1) throw new Error('ambiguous_pdf_popup');
      if (added.length === 1) label = added[0].label ?? (await task.adopt(added[0].page)).label;
      else await pause(500);
    }
    if (!label) throw new Error('pdf_popup_not_found');
    claimed.add(label);
    return {viewer:task.page(label), navigationError:null};
  }

  async function attempt(paper, prior, record, own) {
    const resumable = RESUMABLE.has(prior?.state);
    let viewer = resumable ? await existing(prior.viewer_page) : null;
    if (viewer) Object.assign(record, {article_page:prior.article_page ?? null, observed:prior.observed});
    else {
      // After a user clears a challenge, inspect the same Page instead of reloading it.
      const reused = resumable ? await existing(prior.article_page) : null;
      const page = reused ?? (own.page ??= await freshPage());
      record.article_page = page.label;
      const navigationError = reused ? null : await navigate(page, paper.url ?? `https://doi.org/${paper.doi.trim()}`);
      if (navigationError) {
        stop('article_navigation_failed');
        return {state:'needs_agent', stage:'article', reason:navigationError};
      }
      const article = await waitFor(async () => {
        const info = await inspect(page);
        if (info) info.route = routeOf(info);
        return {ready:!!info?.route, info};
      }, articleTimeoutMs);
      const info = article.info;
      record.observed = {title:info?.title ?? null, doi:info?.doi ?? null,
        url:safeUrl(await page.url().catch(() => null)), route:info?.route ?? null};
      record.timing.article_ready_ms = Date.now() - started;
      if (!article.ready) {
        return info?.challenge ? {state:'human_verification_required', stage:'article'}
          : {state:'needs_agent', stage:'article', reason:'no_pdf_route'};
      }
      record.stage = 'pdf';
      const opened = await openViewer(page, info, record);
      viewer = opened.viewer;
      if (opened.navigationError) {
        stop('pdf_unavailable');
        return {state:'needs_agent', stage:'pdf', reason:opened.navigationError};
      }
    }
    record.stage = 'pdf';
    record.viewer_page = viewer.label;
    await inspect(viewer);
    const loaded = await waitFor(async () => {
      try {
        await viewer.waitForSelector(DOWNLOAD_CONTROL, {state:'visible', timeout:2_000});
        return {ready:true};
      } catch (error) { guard(error); return {ready:false, info:await inspect(viewer)}; }
    }, viewerTimeoutMs);
    record.timing.viewer_ready_ms = Date.now() - started;
    if (!loaded.ready) {
      if (loaded.info?.challenge) return {state:'human_verification_required', stage:'pdf'};
      stop('pdf_unavailable');
      return {state:'needs_agent', stage:'pdf', reason:'viewer_not_ready'};
    }
    const candidatePath = join(runDir, 'candidates', `${paper.key}-a${record.attempt}.pdf`);
    const result = await captureViewer(viewer, DOWNLOAD_CONTROL, candidatePath, {idleTimeoutMs});
    record.timing.saved_ms = Date.now() - started;
    record.capture = {capture_status:result.capture_status, failure_reason:result.failure_reason ?? null,
      elapsed_ms:result.elapsed_ms, round_exit_required:result.round_exit_required,
      cancel_status:result.cancel_status, cancel_error_kind:result.cancel_error_kind};
    if (result.capture_status !== 'saved_candidate') {
      stop('capture_failed');
      await inspect(viewer);
      return {state:'capture_failed', stage:'pdf', reason:result.failure_reason ?? 'capture_failed'};
    }
    if (!await hasPdfEnvelope(candidatePath).catch(() => false)) {
      stop('capture_failed');
      await inspect(viewer);
      return {state:'capture_failed', stage:'pdf', reason:'incomplete_or_invalid_pdf'};
    }
    await viewer.close().catch(guard);
    claimed.delete(viewer.label);
    delete record.viewer_page;
    return {state:'saved', candidate_path:candidatePath, bytes:result.candidate_bytes};
  }

  const queue = papers.filter(p => status.papers[p.key]?.state !== 'saved' && (!only || only.includes(p.key)));
  const own = {page:null};
  for (const paper of queue) {
    const prior = status.papers[paper.key];
    if (!halted && pacer.remaining === 0) halted = 'round_limit_reached';
    if (halted) {
      // Keep an earlier record (and its open Pages) untouched for the rerun.
      status.papers[paper.key] ??= {key:paper.key, doi:paper.doi ?? null, attempt:0, run_id:runId, state:'skipped_halted'};
      log({key:paper.key, state:'skipped_halted'});
      continue;
    }
    const record = {key:paper.key, doi:paper.doi ?? null, attempt:(prior?.attempt ?? 0) + 1,
      run_id:runId, stage:'article', timing:{}};
    await pacer.attempt(async () => {
      record.timing.start_ms = Date.now() - started;
      try { Object.assign(record, await attempt(paper, prior, record, own)); }
      catch (error) {
        if (error instanceof Paused) {
          halted ??= 'paused_user_control';
          record.state = 'paused_user_control';
        } else if (error instanceof RateLimited) {
          stop('publisher_rate_limit');
          Object.assign(record, {state:'rate_limited', reason:error.message});
        } else {
          if (record.stage === 'pdf' && !halted) stop('pdf_unavailable');
          Object.assign(record, {state:'error', reason:safe(error)});
        }
      }
      // A Page left for the user or agent is not reused for the next paper.
      if (record.state !== 'saved' && own.page?.label === record.article_page) own.page = null;
      status.papers[paper.key] = record;
      await saveStatus();
    });
    const {key, state, stage, reason, article_page, viewer_page, bytes} = record;
    log({key, state, stage, reason, page:viewer_page ?? article_page, bytes,
      ms:Date.now() - started - record.timing.start_ms});
  }
  if (own.page) await own.page.close().catch(() => {});

  // Completed browser records are the fast recovery source after a failed save:
  // copy them now instead of clicking an old viewer again (that returned HTML).
  // Identity is decided later by whole-pool content matching, never by record order.
  const recoveryErrors = [];
  if (halted === 'capture_failed') {
    const known = new Set(status.recovered.map(c => c.receipt_id));
    let recordsPage = null;
    try {
      recordsPage = await freshPage();
      await recordsPage.goto('chrome://downloads/', {timeout:10_000});
      await assertDownloadsPageCompatible(recordsPage);
      const rows = (await readRecords(recordsPage, [])).filter(r => r.started_ms >= started - 2_000);
      const ids = rows.map(r => r.id);
      for (const r of rows) {
        if (r.state !== 'completed' || r.removed || !(r.total_bytes > 0) || known.has(r.id)) continue;
        try {
          const copy = await persistCandidate(r.file_path, join(runDir, 'recovered'), {expectedBytes:r.total_bytes});
          status.recovered.push({candidate_path:copy.candidate_path, sha256:copy.sha256,
            completion_evidence:'audited_batch_ui_completed', receipt_id:r.id, source_path:r.file_path,
            event_guid:null, audit:{source_attempt:runId, new_record_ids:ids, attempt_started_ms:started,
              attempt_ended_ms:Date.now(), record:{id:r.id, file_path:r.file_path, state:r.state,
                removed:r.removed, started_ms:r.started_ms, total_bytes:r.total_bytes}}});
        } catch (error) { recoveryErrors.push({receipt_id:r.id, reason:safe(error)}); }
      }
    } catch (error) { recoveryErrors.push({reason:safe(error)}); }
    finally { await recordsPage?.close().catch(() => {}); }
  }

  status.runs.push({run_id:runId, started_ms:started, ended_ms:Date.now(), concurrency:1, pacing:pacer.report, halted});
  await saveStatus();
  const records = papers.map(p => status.papers[p.key] ?? {key:p.key, state:'pending'});
  await writeJson(join(runDir, 'plan.json'), {
    papers:papers.map(({key, doi, title}) => ({key, doi, title})),
    candidates:[
      ...records.filter(r => r.state === 'saved').map(r => ({candidate_path:r.candidate_path,
        trigger_key:r.key, completion_evidence:'sdk_saveAs', capture_status:'saved_candidate',
        round_exit_required:false})),
      ...status.recovered,
    ],
  });
  const pick = (...states) => records.filter(r => states.includes(r.state))
    .map(r => ({key:r.key, state:r.state, stage:r.stage, reason:r.reason, page:r.viewer_page ?? r.article_page}));
  const summary = {run_dir:runDir, requested:papers.length,
    saved:records.filter(r => r.state === 'saved').length,
    pacing:pacer.report,
    needs_user:pick('human_verification_required'), needs_agent:pick('needs_agent', 'error'),
    rate_limited:pick('rate_limited'),
    capture_failed:pick('capture_failed'), not_attempted:pick('skipped_halted', 'paused_user_control', 'pending'),
    recovered_candidates:status.recovered.length, recovery_errors:recoveryErrors, halted,
    elapsed_ms:Date.now() - started};
  log({summary});
  return summary;
}
