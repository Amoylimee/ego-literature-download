import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os, {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import timers from 'node:timers/promises';
import {DOWNLOAD_CONTROL, VIEW_PDF, inspectInPage, runBatch} from '../scripts/run_batch.mjs';

const USER_CONTROL = 'Control of this task space is with the user, either through task.handOff()';

// A small model of the ego TaskSpace: article URLs map to scenarios, and a
// viewer's Download control yields an SDK-like download whose bytes name the paper.
function browser(sites, {saveFails = new Set(), alreadyPage = false, beforeGoto = async () => {}} = {}) {
  const pages = new Map();
  const stats = {activeSaves:0, maxSaves:0, gotos:[], closed:[], trace:[]};
  let next = 1;
  const makePage = url => {
    const label = `p${next++}`;
    let download = null;
    const page = {label, url:async () => page._url, _url:url,
      goto:async target => {
        stats.gotos.push([label, target]);
        stats.trace.push(['goto', target, Date.now()]);
        await beforeGoto(target);
        if (sites[target]?.userControl) throw Error(USER_CONTROL);
        page._url = target;
        return {status:sites[target]?.status ?? 200};
      },
      evaluate:async (fn, arg) => {
        if (fn === inspectInPage) {
          const site = sites[page._url] ?? {};
          return {title:site.title ?? null, doi:null, rate_limit:site.rate_limit, challenge:!!site.challenge,
            view_pdf:site.route === 'view_pdf',
            stamp_href:null, pdf_url:site.route === 'pdf_url' ? site.pdf : null};
        }
        return {has_manager:true, has_shadow_root:true, has_container:true, row_count:0, missing_fields:[], state_values:[]};
      },
      click:async selector => {
        if (selector === VIEW_PDF) {
          const viewer = makePage(sites[page._url].pdf);
          if (alreadyPage) throw Error(`target ABC is already page ${viewer.label}`);
          return {popups:[{label:viewer.label}]};
        }
        assert.equal(selector, DOWNLOAD_CONTROL);
        const key = sites[page._url].key;
        download?.({cancel:async () => {}, saveAs:async path => {
          stats.activeSaves++;
          stats.maxSaves = Math.max(stats.maxSaves, stats.activeSaves);
          await new Promise(resolve => setTimeout(resolve, 20));
          stats.activeSaves--;
          if (saveFails.has(key)) throw Error('save failed https://signed.invalid/token');
          await writeFile(path, sites[page._url].bytes ?? pdfBytes(key));
          stats.trace.push(['saved', key, Date.now()]);
        }});
        return {};
      },
      waitForSelector:async selector => {
        assert.equal(selector, DOWNLOAD_CONTROL);
        if (!sites[page._url]?.viewer) throw Error('timeout');
      },
      waitForEvent:() => new Promise(resolve => {download = resolve;}),
      events:async () => [],
      close:async () => {pages.delete(label); stats.closed.push(label);},
    };
    pages.set(label, page);
    return page;
  };
  makePage('about:blank');
  const task = {
    pages:async () => [...pages.values()],
    newPage:async () => makePage('about:blank'),
    page:label => pages.get(label) ?? {label, url:async () => {throw Error('unknown page');}},
    tabs:async () => [...pages.values()].map(p => ({label:p.label, targetId:p.label, page:p, url:p._url})),
    adopt:async page => page,
  };
  return {task, stats, pages};
}

function article(key, route = 'view_pdf') {
  return {[`https://doi.org/10.1234/${key}`]:{route, key, title:key, pdf:`https://pdf.example/${key}`},
    [`https://pdf.example/${key}`]:{viewer:true, key}};
}
const pdfBytes = key => `%PDF-${key}\n%%EOF\n`;

async function runDir(t, keys) {
  const dir = await mkdtemp(join(tmpdir(), 'ego-batch-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  await writeFile(join(dir, 'papers.json'), JSON.stringify(keys.map(key => ({key, doi:`10.1234/${key}`}))));
  return dir;
}

const pacing = {roundId:'first-round', intervalMs:60_000, maxAttempts:20};
const fast = {articleTimeoutMs:300, viewerTimeoutMs:300, log:() => {}, pacing};

test.beforeEach(async t => {
  const home = await mkdtemp(join(tmpdir(), 'ego-pacing-test-'));
  t.after(() => rm(home, {recursive:true, force:true}));
  t.mock.method(os, 'homedir', () => home);
  const now = Date.now.bind(Date);
  let elapsed = 0;
  t.mock.method(Date, 'now', () => now() + elapsed);
  t.mock.method(timers, 'setTimeout', async ms => { elapsed += ms; });
});

test('the next article starts at least 60 seconds after the previous PDF is saved', async t => {
  const dir = await runDir(t, ['a', 'b', 'c']);
  const {task, stats} = browser({...article('a'), ...article('b'), ...article('c', 'pdf_url')});
  const summary = await runBatch(task, dir, fast);
  assert.equal(summary.saved, 3);
  assert.equal(summary.pacing.attempts, 3);
  assert.equal(stats.maxSaves, 1);
  for (const [previous, next] of [['a', 'b'], ['b', 'c']]) {
    const saved = stats.trace.find(entry => entry[0] === 'saved' && entry[1] === previous);
    const opened = stats.trace.find(entry => entry[0] === 'goto' && entry[1] === `https://doi.org/10.1234/${next}`);
    assert.ok(opened[2] - saved[2] >= 60_000);
  }
  const plan = JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8'));
  assert.deepEqual(plan.candidates.map(c => c.trigger_key).sort(), ['a', 'b', 'c']);
  assert.ok(plan.candidates.every(c => c.completion_evidence === 'sdk_saveAs' && c.round_exit_required === false
    && !('cli_exit_confirmed' in c)));
  for (const c of plan.candidates) assert.equal(await readFile(c.candidate_path, 'utf8'), pdfBytes(c.trigger_key));
});

test('a challenge is returned with its Page and the rerun resumes that Page without reloading', async t => {
  const dir = await runDir(t, ['a', 'b']);
  const sites = {...article('a'), ...article('b')};
  const url = 'https://doi.org/10.1234/a';
  sites[url] = {challenge:true};
  const {task, stats} = browser(sites);
  const first = await runBatch(task, dir, fast);
  assert.equal(first.saved, 1);
  assert.equal(first.needs_user.length, 1);
  const {key, stage, page} = first.needs_user[0];
  assert.deepEqual([key, stage], ['a', 'article']);
  sites[url] = article('a')[url];   // the user cleared the challenge in that Page
  const navigations = stats.gotos.length;
  const second = await runBatch(task, dir, fast);
  assert.equal(second.saved, 2);
  assert.equal(second.pacing.attempts, 3);
  assert.equal(stats.gotos.length, navigations, 'neither the cleared Page nor the saved paper is reloaded');
  const status = JSON.parse(await readFile(join(dir, 'status.json'), 'utf8'));
  assert.equal(status.papers.a.article_page, page);
  assert.equal(status.papers.a.attempt, 2);
  assert.equal(status.runs.length, 2);
});

test('user control halts the batch and leaves remaining papers for a rerun', async t => {
  const dir = await runDir(t, ['a', 'b', 'c']);
  const sites = {...article('a'), ...article('b'), ...article('c')};
  sites['https://doi.org/10.1234/a'].userControl = true;
  const {task, stats} = browser(sites);
  const summary = await runBatch(task, dir, {...fast, concurrency:1});
  assert.equal(summary.halted, 'paused_user_control');
  assert.equal(summary.saved, 0);
  assert.deepEqual(summary.not_attempted.map(r => [r.key, r.state]),
    [['a', 'paused_user_control'], ['b', 'skipped_halted'], ['c', 'skipped_halted']]);
  assert.equal(stats.maxSaves, 0);
});

test('a popup reported as "already page" is used as the viewer', async t => {
  const dir = await runDir(t, ['a']);
  const {task} = browser(article('a'), {alreadyPage:true});
  assert.equal((await runBatch(task, dir, {...fast, pacing:null})).saved, 1);
});

test('a failed save stops further saves and copies completed browser records for matching', async t => {
  const dir = await runDir(t, ['a', 'b']);
  const source = join(dir, 'browser-download.pdf');
  await writeFile(source, '%PDF-a');
  const {task, stats} = browser({...article('a'), ...article('b')}, {saveFails:new Set(['a'])});
  const readRecords = async () => [
    {id:'41', state:'completed', removed:false, started_ms:0, total_bytes:6, file_path:source},
    {id:'42', state:'completed', removed:false, started_ms:Date.now(), total_bytes:6, file_path:source},
    {id:'43', state:'pending', removed:false, started_ms:Date.now(), total_bytes:6, file_path:source},
  ];
  const summary = await runBatch(task, dir, {...fast, concurrency:1, readRecords});
  assert.equal(summary.halted, 'capture_failed');
  await assert.rejects(runBatch(task, dir, {...fast, only:['b'], readRecords}), /batch paused/i);
  const retry = await runBatch(task, dir, {...fast, only:['b'], readRecords,
    pacing:{...pacing, roundId:'after-review', resumeAfterPause:true}});
  assert.equal(retry.saved, 1);
  assert.deepEqual(retry.capture_failed.map(r => r.key), ['a'], 'a is not retried outside `only`');
  assert.deepEqual(summary.capture_failed.map(r => [r.key, r.reason]), [['a', 'save_error']]);
  assert.equal(summary.saved, 0);
  assert.equal(stats.maxSaves, 1);
  assert.equal(summary.recovered_candidates, 1);
  const plan = JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8'));
  const copy = plan.candidates.find(c => c.completion_evidence !== 'sdk_saveAs');
  assert.deepEqual(plan.candidates.filter(c => c !== copy).map(c => c.trigger_key), ['b']);
  assert.equal(copy.completion_evidence, 'audited_batch_ui_completed');
  assert.equal(copy.receipt_id, '42');
  assert.deepEqual(copy.audit.new_record_ids, ['42', '43']);
  assert.ok(!('cli_exit_confirmed' in copy.audit));
  assert.equal(await readFile(copy.candidate_path, 'utf8'), '%PDF-a');
  assert.ok(!JSON.stringify(summary).includes('signed.invalid'));
});

test('invalid paper lists are rejected before the browser is used', async t => {
  const dir = await runDir(t, ['a']);
  const {task, stats} = browser({});
  for (const papers of [[], [{key:'../x', doi:'10.1/x'}], [{key:'a', doi:'10.1/a'}, {key:'A', doi:'10.1/b'}],
    [{key:'a', url:'https://example.org/a'}]]) {
    await writeFile(join(dir, 'papers.json'), JSON.stringify(papers));
    await assert.rejects(runBatch(task, dir, fast), TypeError);
  }
  assert.equal(stats.gotos.length, 0);
});

test('unconfirmed or excessive pacing fails before the first article is opened', async t => {
  const dir = await runDir(t, ['a', 'b']);
  const {task, stats} = browser({});
  await assert.rejects(runBatch(task, dir, {only:['a']}), /confirm the batch/i);
  await assert.rejects(runBatch(task, dir, {...fast, concurrency:3}), /one active paper/);
  await assert.rejects(runBatch(task, dir, {...fast, pacing:{...pacing, intervalMs:0}}), /confirm the batch/i);
  await assert.rejects(runBatch(task, dir, {...fast, pacing:{...pacing, maxAttempts:21}}), /confirm the batch/i);
  assert.equal(stats.gotos.length, 0);
});

test('an unsuccessful attempt uses the round allowance across reruns and TaskSpaces', async t => {
  const dir = await runDir(t, ['a', 'b']);
  const otherDir = await runDir(t, ['c', 'd']);
  const options = {...fast, pacing:{...pacing, maxAttempts:1}};
  const {task, stats} = browser(article('b'));
  const first = await runBatch(task, dir, options);
  assert.equal(first.halted, 'round_limit_reached');
  assert.equal(first.needs_agent[0].key, 'a');
  assert.equal(first.pacing.attempts, 1);
  assert.equal((await runBatch(task, dir, options)).pacing.attempts, 1);
  assert.equal(stats.gotos.length, 1);
  const other = browser(article('c'));
  assert.equal((await runBatch(other.task, otherDir, options)).halted, 'round_limit_reached');
  assert.equal(other.stats.gotos.length, 0);
  assert.equal((await runBatch(task, dir, {...options, only:['b'],
    pacing:{...options.pacing, roundId:'next-round'}})).saved, 1);
});

test('CPE00002 in a PDF popup halts the queue and retains saved candidates', async t => {
  const dir = await runDir(t, ['a', 'b', 'c']);
  const sites = {...article('a'), ...article('b'), ...article('c')};
  sites['https://pdf.example/b'].rate_limit = 'CPE00002';
  const {task, stats} = browser(sites);
  const result = await runBatch(task, dir, fast);
  assert.equal(result.halted, 'publisher_rate_limit');
  assert.equal(result.saved, 1);
  assert.deepEqual(result.rate_limited.map(({key, stage, reason}) => [key, stage, reason]), [['b', 'pdf', 'CPE00002']]);
  assert.deepEqual(stats.gotos.map(([, url]) => url), ['a', 'b'].map(key => `https://doi.org/10.1234/${key}`));
  const plan = JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8'));
  assert.deepEqual(plan.candidates.map(c => c.trigger_key), ['a']);
  await assert.rejects(runBatch(task, dir, {...fast, pacing:{...pacing, resumeAfterPause:true}}), /batch paused/i);
  const otherDir = await runDir(t, ['d', 'e']);
  await assert.rejects(runBatch(task, otherDir, {...fast, pacing:{...pacing, roundId:'new-dir'}}), /batch paused/i);
  assert.equal(stats.gotos.length, 2);
});

test('HTTP 429 on article navigation stops before opening the next article', async t => {
  const dir = await runDir(t, ['a', 'b']);
  const {task, stats} = browser({'https://doi.org/10.1234/a':{status:429}, ...article('b')});
  const result = await runBatch(task, dir, fast);
  assert.equal(result.halted, 'publisher_rate_limit');
  assert.equal(result.rate_limited[0].reason, 'http_429');
  assert.equal(stats.gotos.length, 1);
});

test('a 17-byte PDF with a header and no EOF stops before the next article', async t => {
  const dir = await runDir(t, ['a', 'b']);
  const sites = {...article('a'), ...article('b')};
  sites['https://pdf.example/a'].bytes = '%PDF-1.7\npartial!';
  assert.equal(Buffer.byteLength(sites['https://pdf.example/a'].bytes), 17);
  const {task, stats} = browser(sites);
  const result = await runBatch(task, dir, fast);
  assert.equal(result.halted, 'capture_failed');
  assert.equal(result.capture_failed[0].reason, 'incomplete_or_invalid_pdf');
  assert.equal(result.saved, 0);
  assert.equal(stats.gotos.filter(([, url]) => url.startsWith('https:')).length, 1);
});

test('a concurrent TaskSpace cannot open a second article through another run directory', async t => {
  const dir = await runDir(t, ['a']);
  const otherDir = await runDir(t, ['b']);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = browser(article('a'), {beforeGoto:() => { entered.resolve(); return release.promise; }});
  const second = browser(article('b'));
  const running = runBatch(first.task, dir, fast);
  try {
    await Promise.race([entered.promise, running]);
    await assert.rejects(runBatch(second.task, otherDir, fast), /holds the pacing lock/);
    assert.equal(second.stats.gotos.length, 0);
  } finally { release.resolve(); }
  assert.equal((await running).saved, 1);
  assert.equal((await runBatch(second.task, otherDir, fast)).saved, 1);
  const saved = first.stats.trace.find(([event]) => event === 'saved');
  assert.ok(second.stats.trace[0][2] - saved[2] >= 60_000);
});
