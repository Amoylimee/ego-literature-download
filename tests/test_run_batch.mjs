import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {DOWNLOAD_CONTROL, VIEW_PDF, inspectInPage, runBatch} from '../scripts/run_batch.mjs';

const USER_CONTROL = 'Control of this task space is with the user, either through task.handOff()';

// A small model of the ego TaskSpace: article URLs map to scenarios, and a
// viewer's Download control yields an SDK-like download whose bytes name the paper.
function browser(sites, {saveFails = new Set(), alreadyPage = false} = {}) {
  const pages = new Map();
  const stats = {activeSaves:0, maxSaves:0, gotos:[], closed:[]};
  let next = 1;
  const makePage = url => {
    const label = `p${next++}`;
    let download = null;
    const page = {label, url:async () => page._url, _url:url,
      goto:async target => {
        stats.gotos.push([label, target]);
        if (sites[target]?.userControl) throw Error(USER_CONTROL);
        page._url = target;
      },
      evaluate:async (fn, arg) => {
        if (fn === inspectInPage) {
          const site = sites[page._url] ?? {};
          return {title:site.title ?? null, doi:null, challenge:!!site.challenge, view_pdf:site.route === 'view_pdf',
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
          await writeFile(path, `%PDF-${key}`);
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

async function runDir(t, keys) {
  const dir = await mkdtemp(join(tmpdir(), 'ego-batch-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  await writeFile(join(dir, 'papers.json'), JSON.stringify(keys.map(key => ({key, doi:`10.1234/${key}`}))));
  return dir;
}

const fast = {articleTimeoutMs:300, viewerTimeoutMs:300, log:() => {}};

test('a list is saved in one round with parallel preparation and one save at a time', async t => {
  const dir = await runDir(t, ['a', 'b', 'c']);
  const {task, stats} = browser({...article('a'), ...article('b'), ...article('c', 'pdf_url')});
  const summary = await runBatch(task, dir, {...fast, concurrency:3});
  assert.equal(summary.saved, 3);
  assert.equal(stats.maxSaves, 1);
  const plan = JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8'));
  assert.deepEqual(plan.candidates.map(c => c.trigger_key).sort(), ['a', 'b', 'c']);
  assert.ok(plan.candidates.every(c => c.completion_evidence === 'sdk_saveAs' && c.round_exit_required === false
    && !('cli_exit_confirmed' in c)));
  for (const c of plan.candidates) assert.equal(await readFile(c.candidate_path, 'utf8'), `%PDF-${c.trigger_key}`);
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
  assert.equal((await runBatch(task, dir, fast)).saved, 1);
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
  const retry = await runBatch(task, dir, {...fast, only:['b'], readRecords});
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
