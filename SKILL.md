---
name: ego-literature-download
description: Download and verify academic paper PDFs through Ego Lite. Use for paper-download requests by DOI, title, article URL, or list, including campus access, publisher or institutional login, school WebVPN, visible browser downloads, and PDF identity verification.
metadata:
  version: "0.6.0"
---

# Literature downloads through ego lite

Reuse the user's existing Ego Lite profile and any authorized publisher or institutional session. For PDF verification, resolve a Python environment containing `pypdf`. See the [setup instructions](README.md#安装).

Obtain the requested paper through a visible ego browser workflow, then verify the saved file. This skill uses ego-browser; it does not invoke InstSci, import its cookies, or modify its configuration.

Operate and recover the browser exclusively through the current `ego-browser` CLI/API. Do not use computer-use, desktop automation, or native window controls as a fallback, including to restore a minimized window. If ego cannot perform the required operation, record the limitation and hand off the same TaskSpace for the user to act. Local PDF parsing and rendering remain part of file verification.

## Start

1. Read the installed `ego-browser` skill and run `ego-browser skill`. Follow its current API and platform instructions; do not copy an old browser API example into a new task without checking it.
2. Establish the paper identifier and an absolute output directory in the current task's environment. Resolve the actual installed skill and ego CLI locations on this machine; follow [portable paths](references/path-portability.md) when preparing script inputs. A DOI or article URL is enough to start; open it and act on the live page. Resolve a title only when it does not identify a unique paper. For lists, start independent papers without pre-classifying publishers, access routes, or groups. Choose parallelism from available browser capacity and the task; see [parallel workflow](references/parallel-workflow.md) when multiple workers are involved.
3. Create one TaskSpace for the user goal and reuse its ID across rounds; explicitly requested parallel work may use separate spaces as described in the parallel workflow. Reuse the current ego profile and login. A new tab or TaskSpace is **not** a fresh profile or a new institutional login.

For institutional route selection or publisher-specific navigation, read [publisher routes](references/publisher-routes.md). For the required output fields and status definitions, read [evidence record](references/evidence-record.md).

## Lists: one browser round

For two or more papers, run [`scripts/run_batch.mjs`](scripts/run_batch.mjs) instead of driving each paper through separate agent rounds. In the 2026-10-30 12-paper run, browser work and saves took seconds per paper, but 94% of the 25 minutes passed between tool calls. Fewer rounds matter more than any browser tweak.

1. Write `<runDir>/papers.json` as `[{"key":"zhou2025","doi":"10.…","title":"…"}]` in a new absolute run directory. Keys are portable file names; a title strengthens matching; an `https` article `url` may replace the DOI only together with a title.
2. Run one foreground command whose wait budget covers the batch (Claude Code: Bash `timeout: 600000`; Codex: `yield_time_ms` of at least 600000). Do not background it and poll: each poll is another agent round.

   ```bash
   ego-browser nodejs <<'EOF'
   const {runBatch} = await import('<file URL of resolved skill root>/scripts/run_batch.mjs');
   const task = await taskSpace('<goal name>');
   console.log({space: task.spaceId});
   await runBatch(task, '<absolute runDir>');
   EOF
   ```

   It opens up to four articles at a time, follows the observed PDF route (ScienceDirect `View PDF`, IEEE `stamp.jsp`, or the page's `citation_pdf_url`), waits for the viewer's Download control and saves viewers one at a time. It prints one short JSON line per paper and a summary, never page snapshots, and updates `status.json` after every paper and the matcher input `plan.json` at the end, both in `runDir`. When Ego hands control to the user (for example on a ScienceDirect challenge), the command prints only the hard-stop message and discards the script's output; read `status.json` instead.
3. Act only on the summary:
   - `needs_user`: Pages still showing a verification challenge. Try a visible, operable challenge as described under interruptions; for the rest, call `task.handOff()` once and give the user every listed Page label together. After confirmation, rerun the same command with `takeOverTaskSpace(<id>)` in place of `taskSpace(…)`. Saved papers are skipped, and cleared Pages are inspected without reloading. Use `takeOverTaskSpace` only after a user handoff; on a space the agent still owned it hung for minutes in testing, while `taskSpace(<id>)` resumed it at once.
   - `needs_agent`: no recognized PDF route, or the viewer never exposed Download. Continue those papers with the single-paper flow below from their recorded Page labels.
   - `halted: capture_failed`: saving stopped and completed browser download records were already copied into `recovered/`. If the command does not exit, stop only that exact ego CLI. Run the matcher before anything else; rerun with `runBatch(task, runDir, {only:[…]})` only for papers it still reports missing.
   - `halted: paused_user_control`: hard stop. Wait for the user, then take over and rerun.
4. After the command has actually exited, match the whole pool once and copy accepted files:

   ```text
   python <skill-root>/scripts/assign_candidates.py <runDir>/plan.json --report <runDir>/report-<HHMM>.json --output-dir <destination> --cli-exit-confirmed
   ```

   `--cli-exit-confirmed` asserts that the ego command producing the candidates exited; it never overrides an explicit failure. Use the report as the per-paper evidence (hash, pages, provenance, identity) instead of writing a separate archive script; move accepted files into category folders afterwards if requested.

## Acquire

1. Open the DOI/article URL using the current browser session and inspect the page. Follow the visible route that is available, including campus access, an institution VPN, WebVPN, or retained publisher authentication. Use [publisher routes](references/publisher-routes.md) as prior evidence, not a prerequisite or exhaustive support list. When WebVPN is needed, use its actual portal entry and produced URLs rather than inventing rewritten hosts.
2. Confirm the article's title and DOI on the visible page. Inspect the access control or institution menu when relevant. Record institutional recognition separately from open-access status: recognition alone does not prove the paper requires a subscription.
3. Arm the download event before clicking the visible PDF control, then save in the same round, or use `captureViewer`. Prepare other papers while viewers load, but save one viewer at a time: concurrent SDK saves have twice attached another paper's file and stalled finalization, while a serial save from a loaded viewer takes under two seconds. For lists, use the batch runner above; the other [batch tools](references/batch-download-tools.md) cover native record collection and multi-agent pools. Pass the server's declared byte total as `expectedBytes` when available and useful for detecting truncation. Give the user brief progress updates as pages resolve: report the observed state, action taken, result, and what is still running or blocked. A failed paper should not stop independent papers.
4. Record the observed route and any intervention. Do not store signed PDF URLs, cookies, credentials, SSO tickets, or entire browser state in the manifest. Preserve screenshots locally only when they contain no unnecessary personal information.

Keep browser output small: print a snapshot only to choose an unfamiliar target, and print short structured state otherwise. Read references only when their situation occurs.

Use the visible browser for the access and download claim. An HTTP status, copied URL, or HTML file named `.pdf` is not proof of a successful PDF download. Do not replace a failed browser route silently with an open-access mirror.

## Verify

Run the bundled helper with a Python environment containing `pypdf` when file identity or integrity needs checking:

```text
python scripts/verify_pdf.py /absolute/path/paper.pdf --doi 10.xxxx/example --title "Expected article title"
```

The helper returns file validity, SHA-256, page count, and first-two-page text identity evidence. Supply an expected DOI or title. A clear match with no conflicting primary DOI is normally enough for an unambiguous text PDF. Inspect a rendered page when the helper reports conflict or ambiguity, text is insufficient, the PDF is scanned, a publisher cover may obscure the article, or the task requires strict visual review. A conflicting primary DOI overrides a title match; multiple primary DOI candidates require review. Treat `identity_match: null` as unresolved. The helper establishes neither browser provenance nor visual appearance; see [diagnosis](references/diagnostic-guide.md) for limits. If an explicit DOI is absent, match the title and available bibliographic details; use a visual check if they do not establish identity clearly.

When visual review is needed, inspect the first article page in the browser or a local PDF render; if a publisher cover precedes it, inspect both. Compare the visible identity and readability. Do not treat a file extension, hash, page count, or visual appearance alone as identity proof.

## Handle interruptions

- For a webpage verification challenge, follow [verification handling](references/diagnostic-guide.md#handle-webpage-verification): inspect the page, operate visible steps through ego's documented Page APIs, and re-observe after each step. A verification page alone does not require human handoff. Continue the same Elsevier paper when the challenge presents a usable next step; hand off only when it is unreadable, needs user-only input, or loops without progress. Record whether the agent or user acted; do not change fingerprints to evade a block.
- When credentials, OTP, browser-owned permission prompts, or an unresolved verification require the user, record the [continuation checkpoint](references/evidence-record.md#continuation-checkpoint), hand off the same TaskSpace and state the exact action. After confirmation, follow [authentication continuation](references/diagnostic-guide.md#resume-after-user-authentication); a missing space does not establish login failure.
- On an explicit IP restriction, account lock, or repeated access denial, stop that publisher attempt and record the displayed error. Do not repeatedly reload, create another space, or switch exits to evade it.
- A single unexpected navigation merits inspection of the current page before any retry. Do not clear the user's profile, change global proxy/VPN settings, or restart the browser as a routine download step.
- If the user pauses a publisher, exclude its pages from testing until they explicitly resume it. Continue independent skill work or other requested publishers.

After a failed save, read the completed browser download records before any retry and copy them with `persistCandidate`; content matching then decides identity. Do not click Download again in a viewer whose download already completed: in the 2026-10-30 run that retry returned HTML.

For a failed or stalled attempt, inspect the current page, error and browser download records first, then use [diagnosis](references/diagnostic-guide.md) for the observed problem. Measure byte-range throughput only after repeated interruptions, when investigating root cause, or when the user asks. If a PDF viewer has loaded but no file was saved, use [viewer recovery](references/pdf-viewer-recovery.md) in the same TaskSpace. These adapt InstSci methods; they do not establish publisher support in ego.

## Deliver

For an ordinary single-paper request, report the saved path, observed paper identity, PDF validity and page count, plus any unresolved point. Do not create a full manifest by default. For batches, recovery, user handoff, or reproducibility work, use the [full evidence record](references/evidence-record.md) and retain per-paper outcomes and failures.

Finish the TaskSpace according to the ego guide after successful completion. Report the PDF path, paper identity, page count, and actual access route. State any manual login/verification, reused session, or unresolved identity. Claim a new-session success only if that condition was actually tested.
