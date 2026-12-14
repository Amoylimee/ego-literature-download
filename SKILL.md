---
name: ego-literature-download
description: Download and verify academic paper PDFs through Ego Lite. Use for paper-download requests by DOI, title, article URL, or list, including campus access, publisher or institutional login, school WebVPN, visible browser downloads, and PDF identity verification.
metadata:
  version: "0.6.1"
---

# Literature downloads through ego lite

Reuse the user's existing Ego Lite profile and any authorized publisher or institutional session. For PDF verification, resolve a Python environment containing `pypdf`. See the [setup instructions](README.md#安装).

Obtain the requested paper through a visible ego browser workflow, then verify the saved file. This skill uses ego-browser; it does not invoke InstSci, import its cookies, or modify its configuration.

Operate and recover the browser exclusively through the current `ego-browser` CLI/API. Do not use computer-use, desktop automation, or native window controls as a fallback, including to restore a minimized window. If ego cannot perform the required operation, record the limitation and hand off the same TaskSpace for the user to act. Local PDF parsing and rendering remain part of file verification.

## Start

1. Read the installed `ego-browser` skill and run `ego-browser skill`. Follow its current API and platform instructions; do not copy an old browser API example into a new task without checking it.
2. Establish the paper identifier and an absolute output directory. Follow [portable paths](references/path-portability.md) to resolve the installed skill and ego CLI. For a single paper, open its DOI or article URL and proceed. For a list, count the papers and confirm the pace below before opening publisher pages.
3. Use one TaskSpace for the goal and reuse its ID, profile and login across rounds.

For institutional route selection or publisher-specific navigation, read [publisher routes](references/publisher-routes.md). For the required output fields and status definitions, read [evidence record](references/evidence-record.md).

## Confirm the pace for a list

Before opening any article in a list, tell the user how many papers are pending and propose a concrete pace. Ask once for the round unless the user already gave compatible limits. For example, “There are 54 papers left. Shall I start with 20, open and download one paper at a time, and wait at least 60 seconds after each attempt before starting the next? I'll pause and report if access is restricted.” A routine single-paper request goes straight to the browser.

Keep one paper active from article navigation through PDF capture. Wait at least 60 seconds after each attempt and cap the approved round at 20 attempts, including failed attempts and browser retries. Use stricter limits the user or the access provider specifies. Count across agents, tabs, TaskSpaces and access routes. The runner uses a shared queue on this machine because DOI redirects and PDF hosts can lead to the same publisher. While waiting for confirmation, prepare and deduplicate the list locally.

## Run the confirmed list

Use [`scripts/run_batch.mjs`](scripts/run_batch.mjs) for batches. Assign a unique round ID after confirmation and keep that ID and its limits for all continuations of the same round. Once the allowance is spent, get approval for the next round before assigning a new ID.

1. Write `<runDir>/papers.json` as `[{"key":"zhou2025","doi":"10.…","title":"…"}]` in a new absolute run directory. Keys are portable file names; a title strengthens matching; an `https` article `url` may replace the DOI only together with a title.
2. Start one browser command. Budget for the page loads, transfers and the intervals you confirmed. If the tool yields before the command exits, keep monitoring that command and read its checkpoints. A second command cannot run a parallel batch on the same machine.

   ```bash
   ego-browser nodejs <<'EOF'
   const {runBatch} = await import('<file URL of resolved skill root>/scripts/run_batch.mjs');
   const task = await taskSpace('<goal name>');
   console.log({space: task.spaceId});
   await runBatch(task, '<absolute runDir>', {
     pacing: {roundId: '<unique approved round ID>', intervalMs: 60000, maxAttempts: 20},
   });
   EOF
   ```

   The runner follows the observed PDF route (ScienceDirect `View PDF`, IEEE `stamp.jsp`, or the page's `citation_pdf_url`) and completes one attempt before the next article. It writes `status.json` throughout and `plan.json` at the end. Ego may suppress script output when handing control to the user. Read the status file after the command exits.
3. Use the summary to decide what comes next.
   - `needs_user` or `halted: paused_user_control`: follow the authentication or verification instructions below. Resume the same TaskSpace and approved pace. Use `takeOverTaskSpace(<id>)` only after user handoff. Saved papers are skipped and cleared Pages are inspected without reloading.
   - `halted: round_limit_reached`: match the saved papers and report the remainder. Confirm the next round before continuing.
   - `halted: publisher_rate_limit`, `article_navigation_failed`, `pdf_unavailable`, or `capture_failed`: stop publisher traffic and report the stage, observed warning or failure, and pending count. For a capture failure, confirm CLI exit and match completed browser records already copied to `recovered/`. Inspect the existing page or local download evidence before any retry. After the user confirms access can resume and approves a new round, pass its new `roundId` with `resumeAfterPause: true` inside `pacing`. Use `only` to limit retries to missing papers.
   - `needs_agent` with no batch halt: inspect the recorded Page for an unfamiliar route. Treat manual publisher actions as part of the same pace and attempt allowance. Use the single-paper actions below for the actual navigation and capture.
4. After the command has actually exited, match the whole pool once and copy accepted files:

   ```text
   python <skill-root>/scripts/assign_candidates.py <runDir>/plan.json --report <runDir>/report-<HHMM>.json --output-dir <destination> --cli-exit-confirmed
   ```

   `--cli-exit-confirmed` asserts that the ego command producing the candidates exited; it never overrides an explicit failure. Use the report as the per-paper evidence (hash, pages, provenance, identity) instead of writing a separate archive script; move accepted files into category folders afterwards if requested.

## Acquire

1. Open the DOI/article URL using the current browser session and inspect the page. Follow the visible route that is available, including campus access, an institution VPN, WebVPN, or retained publisher authentication. Use [publisher routes](references/publisher-routes.md) as prior evidence, not a prerequisite or exhaustive support list. When WebVPN is needed, use its actual portal entry and produced URLs rather than inventing rewritten hosts.
2. Confirm the article's title and DOI on the visible page. Inspect the access control or institution menu when relevant. Record institutional recognition separately from open-access status: recognition alone does not prove the paper requires a subscription.
3. Arm the download event before clicking the visible PDF control, then save in the same round, or use `captureViewer`. Finish the current attempt before opening another paper. Use the paced runner for lists and the [batch tools](references/batch-download-tools.md) for local record recovery. Pass an already observed server byte total as `expectedBytes` when available. Report progress and outstanding items briefly.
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
- On the first rate limit or access restriction (including HTTP 429 or `CPE00002`), stop requests to the affected publisher immediately. Pause the queue at the first unexpected truncated, interrupted or unreadable PDF response and inspect the current evidence. Keep verified files and return the remaining queue to the user. Resume on a newly approved round after access has been checked.
- A single unexpected navigation merits inspection of the current page before any retry. Do not clear the user's profile, change global proxy/VPN settings, or restart the browser as a routine download step.
- If the user pauses a publisher, exclude its pages from testing until they explicitly resume it. Continue independent skill work or other requested publishers.

After a failed save, read the completed browser download records before any retry and copy them with `persistCandidate`; content matching then decides identity. Do not click Download again in a viewer whose download already completed: in the 2026-10-30 run that retry returned HTML.

For a failed or stalled attempt, inspect the current page, error and browser download records first, then use [diagnosis](references/diagnostic-guide.md) for the observed problem. Measure byte-range throughput only after repeated interruptions, when investigating root cause, or when the user asks. If a PDF viewer has loaded but no file was saved, use [viewer recovery](references/pdf-viewer-recovery.md) in the same TaskSpace. These adapt InstSci methods; they do not establish publisher support in ego.

## Deliver

For an ordinary single-paper request, report the saved path, observed paper identity, PDF validity and page count, plus any unresolved point. Do not create a full manifest by default. For batches, recovery, user handoff, or reproducibility work, use the [full evidence record](references/evidence-record.md) and retain per-paper outcomes and failures.

Finish the TaskSpace according to the ego guide after successful completion. Report the PDF path, paper identity, page count, and actual access route. State any manual login/verification, reused session, or unresolved identity. Claim a new-session success only if that condition was actually tested.
