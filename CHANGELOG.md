# Changelog

## 3.2.54

### Patch Changes

- Search saved workspace files with Instant Grep in Code and Plan. Batch related searches and find matches without
  configuring embeddings or a vector database. The previous codebase indexing setup has been removed.
- Follow symbols to implementations and incoming callers, find symbols across files, and preview nearby source using
  VS Code language providers.
- Give Alpha more context when an edit fails to match or a test fails. Source excerpts respect read permissions.
- Preserve pending instructions and attachments during context compaction. Let Alpha search earlier messages in the
  current conversation.
- Add a reproducible engineering evaluation suite with private checks for incomplete repairs.

## 3.2.53

### Patch Changes

- Protect nested Git repositories and linked worktrees during checkpoint restores. Recover from an interrupted first
  checkpoint without overwriting existing history.
- Keep drafts and images when retrying a request. Prevent older approval prompts from answering a newer request.
- Keep the selected chat in focus when background tasks start, and allow saved chats to reopen after a failed load.
- Honor Stop while a request is starting or a command is queued. Keep final terminal output available after shell exit.
- Notify you when a scheduled task needs approval, and open the waiting chat from the notification.
- Respect account changes during sign-in, MCP requests, and context compaction. Preserve usage totals across partial
  provider responses.

## 3.2.52

### Patch Changes

- Preserve chat reading positions and focus while saved history loads and background sessions update.
- Keep settings drafts, approvals, and task controls aligned with the selected chat.
- Trim unused space around Mermaid diagrams in chat, editor previews, and PNG exports. Add the built-in
  `mermaid-design` skill for readable layouts in the sidebar.
- Harden cancellation, error reporting, saved state, and provider input handling, with TypeScript cleanup and
  regression coverage across the extension and webview.

## 3.2.51

### Patch Changes

- Save incoming sub-agent results in an ordered batch so the parent chat can continue sooner. Each result keeps its own receipt.
- Reduce the time spent rechecking unchanged Worker proposals after commands and looking up active agents in a long-running chat.
- Load sub-agent cards when the agents panel first opens and skip updates to unchanged cards. Long chats also avoid repeated model lookups and send fewer background transcript previews.

## 3.2.50

### Patch Changes

- Let overlapping verification commands finish saving their results. A turn can finish without an unnecessary Resume prompt, and detailed error info records when commands exited and what Alpha was waiting for.
- Keep your reading position when you reopen a long chat and show newer messages as you scroll. A saved position inside folded work opens at that turn's answer.

## 3.2.49

### Patch Changes

- Fix a recurring workspace verification warning that prevented later replies in the same chat from completing. The original operation still records that its changes could not be verified.
- Keep late command errors attached to the turn that started the command. A background command finishing during a follow-up no longer interrupts that follow-up.

## 3.2.48

### Patch Changes

- Show recent answers while saved chat history loads. Completed background chats release idle resources after a minute.
- Restore the last sidebar chat after a window reload and keep your reading position when switching between chats.
- Open long histories around the saved message and load earlier messages in pages as you scroll upward.

## 3.2.47

### Patch Changes

- Reopening a saved chat keeps the end of the final answer in view while diagrams load. Scrolling up preserves your
  reading position.

## 3.2.46

### Patch Changes

- Keep the final answer while background command results settle. Show it once when verification succeeds and preserve
  earlier chat messages when a later response is empty.
- Save completed task status when a Windows file lock clears. If another writer changes the history in the meantime,
  preserve that edit.

## 3.2.45

### Patch Changes

- Run applicable verification directly on Windows. If a required Linux check cannot run, Alpha reports that check and continues with the available Windows checks.

## 3.2.44

### Patch Changes

- Keep the agent moving after a command finishes. Chat can deliver the final status update in the background.

## 3.2.43

### Patch Changes

- Keep Stop, approvals, and recovery tied to the correct turn. Preserve completed work and keep stale command output
  out of replacement turns.
- Keep chat history, queued drafts, and editor focus with the chat you select. Protect saved profiles during concurrent
  edits.
- Reduce repeated terminal processing and webview updates. Keep file and commit searches responsive while chat
  actions run.
- Settle scheduled runs safely during shutdown and keep MCP connections aligned with the current workspace.
- Save new tickets directly in their selected status. Preserve focus when an HTML preview refreshes with the same
  content, and use the new brief and runbook examples to get started.

## 3.2.42

### Patch Changes

- Package the built-in `$alpha-tickets` skill for all six supported platforms. The in-app announcement shows how to
  select the bundled skill explicitly with `$builtin:alpha-tickets` to review a backlog against a spec.

## 3.2.41

### Patch Changes

- Add the built-in `$alpha-tickets` skill. Select it in chat to turn a spec into a ticket draft, review a backlog,
  or verify completed work against a ticket's success criteria. Draft and review in Plan or Code, and save ticket
  changes in Code with the usual approvals.

## 3.2.40

### Patch Changes

- Keep the same turn running when you steer between tool calls. The next model call receives your guidance once
  along with any saved tool result. Interrupted command reads no longer leave the task waiting after the command exits.
- Let GPT and Claude look up definitions and references through VS Code language providers in both Code and Plan.
- Let Claude Haiku 5.5 on GitHub Copilot make targeted text edits in Code using the usual write approval.
  Alpha also checks for file encoding changes before applying a pending edit.
- Keep live reasoning visible in an open chat while another chat view is still loading.

## 3.2.39

### Patch Changes

- Prepare independent read-only commands together and run them in parallel after approval, with results delivered in
  their original order.
- Reduce repeated work in model request preparation, file reads, and command output handling.
- Improve cancellation, recovery, and completion checks across agent turns.
- Improve the readability of chat text and code blocks.
- Remove the Incident Dashboard, its Settings toggle, and the raw API and UI history buttons.

## 3.2.38

### Patch Changes

- Route standalone requests for a new chat to the separate-chat tool and remove the subagent fallback for those requests.
- Wait for active subagents before starting the missing workspace receipt timeout. Explain how to continue after a checkpoint
  restore when a receipt is still missing.
- Show browser approvals and execution results separately, settle interrupted browser activity, and limit automatic
  browser discovery to requests about browser work.
- Answer questions directly when the conversation has enough context and pause turns that repeatedly retry blocked tools.
- Load repository `.alpha/rules/` from nested workspaces and give user and project coding conventions priority over
  built-in style defaults.
- Add Windows guidance to check for a WSL distribution before attempting Linux verification.

## 3.2.37

### Patch Changes

- Run independent Git checks together when detecting workspace changes around shell commands.
- Skip provider token counts for text and text-only tool results when the request is safely below context limits.
- Keep reading model responses while reasoning updates are delivered to the UI, and keep interleaved assistant text in
  the same chat message.

## 3.2.36

### Patch Changes

- Collect editor diagnostics once after a multi-file patch, with a cancellable wait and a 100 ms minimum for
  background files.
- Skip workspace mutation scans for audited `rg` reads and retain their command sessions after handoff.
- Remove a duplicate working-phase event before model requests and queue progress telemetry off the tool startup path.

## 3.2.35

### Patch Changes

- Keep file, ticket, and skill suggestions scoped to the chat or workspace draft that requested them.
- Let Tab move focus when the composer has no selectable suggestion. Keep pasted and dropped images with their draft
  while the attachments load.
- Coordinate chat history deletion with active sessions and pending history writes.
- Improve cancellation during Gemini streaming, handle stalled VS Code model streams, and route Azure OpenAI v1
  endpoints through the standard OpenAI client.

## 3.2.34

### Patch Changes

- Fork a chat from the toolbar, history, or the `/fork` command. The new chat uses the same checkout and inherits the conversation through its latest completed reply.
- Show the active chat name beside the chat switcher and delete saved chats in bulk from the current project.
- Keep interleaved streamed text together in the completed reply. Queue or steer new input as a task completes.
- Wait for command receipts outside the workspace mutation gate and recheck verification before completing. Let new guidance or cancellation interrupt the wait.

## 3.2.33

### Patch Changes

- Send grouped answers directly from the last question and display longer question headers.
- Keep a completed subagent report when an interrupt arrives during finalization. Command output receipts now explain how to retrieve output in the originating task.
- Remove avoidable waits after command completion, during background file diagnostics, and when displaying provider countdowns.
- Reduce repeated work when preparing long VS Code language-model histories, restoring empty message queues, and rendering streamed text.
- Keep composer file searches with the active task, preserve saved provider settings when discarding edits, and release stale timers and watchers.
- Update dependencies used by file matching, web requests, MCP, and webview builds.

## 3.2.32

### Patch Changes

- Keep active tasks with their live VS Code extension host when a delayed heartbeat would otherwise interrupt them.
- Save large chat transcripts faster and reduce the time spent checking provider history before tools run.
- Finish saving a stopped turn when cancellation arrives while the next model request is being prepared.

## 3.2.31

### Patch Changes

- Use built-in Windows PowerShell 5.1 for Alpha’s background commands and interactive terminals. The model receives matching PowerShell 5.1 syntax guidance.
- Keep PowerShell script declarations intact and capture UTF-8 output for ordinary background commands. Use `exit $LASTEXITCODE` when a command needs a native program’s exact exit code.

## 3.2.30

### Patch Changes

- Show what Alpha is waiting for before a task can finish.
- Recheck completion automatically when command results settle, including when a command exits during the final check.
- Deliver each subagent result once through steering and task reload.
- Keep sidebar status updates flowing while an editor panel is slow.

## 3.2.29

### Patch Changes

- Reduce repeated API requests while commands are quiet and show elapsed command waits in chat.
- Preserve accepted steering through turn recovery so Continue delivers the message once.

## 3.2.28

### Patch Changes

- Recommend longer waits for delegated work to reduce repeated model requests. Subagent updates and user steering can end the wait early.

## 3.2.27

### Patch Changes

- Use VS Code’s tool grants for integrated browser actions in Auto and Full Access, avoiding a second confirmation in Alpha.
- Require explicit Alpha approval before selecting local files in a browser dialog.
- Document how to manage VS Code browser tool grants from the Command Palette.

## 3.2.26

### Patch Changes

- Fix false runtime takeover errors during task saves and match terminal startup, output, and exit events to the command that owns them.
- Preserve completed tasks and task history across overlapping saves and recovery. Propagate cancellation and request deadlines through provider and task operations.
- Verify managed worktree ownership before cleanup and confirm the destination checkout before applying delegated changes.
- Preserve attachments on follow-up answers, route Git suggestions to the requesting chat, and validate mode imports before saving them.
- Update the extension and in-app release announcement to 3.2.26. The minimum supported host is VS Code 1.125.0 and the release reference is VS Code 1.141.0.

## 3.2.25

### Patch Changes

- Reorganize settings into Providers, Tools & agents, Preferences, and Advanced, with focused help, searchable controls, and validation that preserves unsaved edits.
- Clarify intended behavior, constraints, and observable success before substantial implementation, reusing requirements already present in the conversation or task context.
- Keep parent goals and dependency contracts in delegated work, verify combined workflows in the integrated workspace, and reuse valid checks while reporting remaining gaps.
- Remove retired telemetry and reporting controls and retain compatibility handling for saved settings.
- Update the extension, VSIX, and in-app release announcement together for Alpha 3.2.25. VS Code 1.125.0 remains the minimum; exact VS Code 1.141.0 remains the reference host.

## 3.2.24

### Patch Changes

- Refresh the composer with compact profile, approval, and reasoning menus, a reasoning slider, and a Plan badge while preserving keyboard mode switching.
- Preserve current task messages and durable verification evidence when concurrent updates refresh the UI.
- Run all admitted lifecycle handlers through a bounded queue, order interruption cleanup before the terminal record, and distinguish a fork's first activation from a resumed session.
- Make the project-instruction byte budget configurable in user settings, warn about truncated or skipped guidance, and allow skill discovery in Plan while retaining read-only execution policy.
- Preserve lifecycle-hook context across provider formats and defer tokenizer and AWS credential loading until first use.
- Update the extension, VSIX, and in-app release announcement together for Alpha 3.2.24. VS Code 1.125.0 remains the minimum; exact VS Code 1.141.0 remains the reference host.

## 3.2.23

### Patch Changes

- Simplify the profile selector by removing internal instruction labels and redundant footer text, while preserving search, pinning, settings access, and an accessible dropdown name.
- Update the in-app release announcement for Alpha 3.2.23.

## 3.2.22

### Patch Changes

- Simplify settings around skills, Code and Plan, and English. Keep `/skill-name` available while removing the separate custom-command setup, marketplace, and prompt-enhancement controls.
- Use native VS Code file review and expand embedding-model configuration for code search.
- Accept ordinary final responses without synthetic continuation while preserving explicitly pending work, cancellation, and structured tool results.
- Serialize approval prompts across concurrent reads in the same task, allow approved reads to run together, and cancel queued approvals promptly.
- Apply task approval-mode changes during a turn, including the pending permission prompt, while preserving deny rules, protected files, and inherited child limits.
- Accept one reviewed real extension live smoke for release, including an explicitly reused Luna pass with its original execution identity; keep broader live comparisons optional.
- Run independent release gates and six native package builds in parallel, then require complete source-bound evidence and matching package bytes before publication.
- Verify complete tool receipts against bounded lifecycle previews and align live patch tests with whole-patch preflight validation.
- Update the extension and in-app release announcement together for Alpha 3.2.22. VS Code 1.125.0 remains the minimum; exact VS Code 1.141.0 remains the reference host.

## 3.2.21

### Patch Changes

- Refine model-request lifecycle hooks and provider recovery while preserving structured tool results and reasoning continuity.
- Return the recorded result when a command finishes before a later control request, avoiding spurious command-is-no-longer-running errors.
- Fold completed-turn activity consistently, including file-change groups, and improve task-history loading and navigation.
- Dismiss ticket import and export notices automatically after a short delay.
- Move automated extension-host and live Copilot testing to exact VS Code 1.141.0 while preserving the VS Code 1.125.0 installation minimum and existing older-host capabilities.
- Update the extension and in-app release announcement together for Alpha 3.2.21.

## 3.2.20

### Patch Changes

- Align task completion with provider turn signals, bound reasoning-only compatibility continuations, and recover transient streaming interruptions without replaying accepted mutations.
- Preserve conversation history when required compaction fails, and mark incomplete tool output explicitly during interrupted-task recovery.
- Expand command, MCP, and asynchronous lifecycle hooks with Codex-compatible event names, matcher groups, retained output, and same-turn Stop feedback. Keep rewritten command aliases consistent while preserving Alpha's native approvals and workspace protections.
- Consume ready asynchronous hook feedback before completion; honor Stop decisions before optional compaction or automatic continuation.
- Let healthy verification commands follow their execution budget while keeping lost-process and stalled-receipt recovery bounded. Refresh advisory verification evidence before presenting it to the model.
- Select the matching retained instructions and collaboration guidance for GPT-6.1 Terra.
- Add the Alpha Tickets overview and observed progress chart, previewed ZIP/Markdown import and export, and revision-checked batch deletion with one approval.
- Update the extension, VSIX, and in-app release announcement together for Alpha 3.2.20. VS Code 1.125.0 remains the minimum; exact 1.138.0 remains the reference host.

### Validation Notes

- Harness changes have deterministic regression, shared-type, managed-agent certification, and exact VS Code 1.138.0 coverage. Local minimum-host startup remains blocked by a Windows editor-update mutex.
- GitHub publication requires the release workflow's clean-runner validation, including exact VS Code 1.125.0 compatibility and verified packages for all six supported platform targets.

## 3.2.19

### Patch Changes

- Keep reasoning controls available in blank chats when background lifecycle updates omit reasoning metadata. Preserve explicit unavailable results and reset the projection when the model, provider, or profile changes.
- Give independent chats host-attributed task-assignment context while preserving agent-message provenance, approval requirements, and workspace limits. Restore the same context after reload.
- Strengthen managed-agent close, cancellation, follow-up, and queued-steering ownership while retaining Codex-aligned turn completion.
- Protect transcript persistence and interrupted-history repair against concurrent edits and stale runtime owners.
- Improve MCP pagination and approval isolation, custom-tool validation, patch boundaries, and subprocess cleanup.
- Reduce repeated prompt/catalog and token-counting work, bound retained terminal resources, and improve streaming transcript, composer, and agent-navigation updates.
- Harden Ticket and scheduled-task storage against malformed saved data and concurrent updates; extend deterministic lifecycle, stress, and performance-audit coverage.
- Update the extension and in-app announcement together for Alpha 3.2.19. VS Code 1.125.0 remains the minimum; exact 1.138.0 remains the reference host.

### Validation Notes

- Local exact VS Code 1.138.0 smoke tests and focused reasoning/handoff regressions pass. Local minimum-host startup is blocked by a Windows editor-update mutex; the release workflow verifies VS Code 1.125.0 on a clean runner before publication.
- The supplemental rendered reasoning fixture passes its reasoning scenarios, then stops at a Windows send-and-steer shortcut assertion. This full fixture remains unverified; the required rendered release gate covers composer, transcript, input, and managed-agent interactions separately.

## 3.2.18

### Patch Changes

- Complete stopped sub-agent runs even when their terminal event is missing, release execution capacity, and prevent duplicate result publication. Add regression coverage for twelve children across repeated waves.
- Align sub-agent context inheritance, named-agent defaults, follow-up identity, and fork selection more closely with Codex CLI while preserving Alpha's approval and workspace protections.
- Apply one shared 32 KiB budget to discovered AGENTS instruction files, including personal and descendant files, while preserving source order and UTF-8 boundaries. Global custom instructions remain separate.
- Run new sub-agents in the parent's shared workspace with inherited permissions; preserve review and recovery for saved isolated Worker changes.
- Show each sub-agent's captured model and effective reasoning level in task rows, links, and headers without borrowing current parent settings.
- Strengthen interrupted transcript recovery, provider reasoning continuity, tool-result persistence, command cleanup, and completion checks.
- Preserve malformed completed tool calls as correlated error results so the model can correct its response without executing the rejected tool.
- Improve native tool parsing, managed-agent addressing, skill discovery, and OAuth authorization for supported MCP servers.
- Refresh Alpha's wolf icons and welcome artwork, clarify agent navigation, and improve Markdown table readability, keyboard scrolling, and theme support.
- Build macOS ARM64 releases on GitHub's supported macOS 15 runner as the macOS 14 image retires.
- Update the extension version and in-app announcement together for Alpha 3.2.18. VS Code 1.125.0 remains the minimum; exact 1.138.0 remains the reference host.

## 3.2.17

### Patch Changes

- Add Grok 4.7 and GPT-6.1 Terra to the GitHub Copilot picker; make Grok 4.6, Claude Haiku 5.5, GPT-6 Luna, and GPT-6 Sol selectable alongside the complete GPT-5.6 family, GPT-6 Astra, and GPT-6.1 Sol.
- Recognize GPT-5.6 and Grok display names while preserving exact live routing identities and host availability checks.
- Keep conservative capability defaults for new models until Copilot-specific limits are verified.
- Include the pending task-recovery and delegation fixes, including inherited Full Access, interrupted worker recovery, question waiting, and saved provider routing.
- Keep older transcript messages readable when the webview reloads.
- Update the extension, VSIX release, and in-app announcement together for Alpha 3.2.17.

## 3.2.16

### Patch Changes

- Keep active chats' resolved reasoning state instead of replacing it with a fresh Copilot preview that can incorrectly report Unavailable.
- Show the next-step indicator only when the applied reasoning level, custom token, or enabled token budget actually changes; metadata refreshes and equivalent settings no longer create a false pending change.
- Preserve the task's saved reasoning choice and identity while its runtime state is being restored.
- Update the extension and in-app announcement together for Alpha 3.2.16.

## 3.2.15

### Patch Changes

- Restore GPT-5.6 Sol, Terra, and Luna in OpenAI, Sign in with ChatGPT, GitHub Copilot, OpenRouter, and Amazon Bedrock.
- List None, Low, Medium, High, XHigh, and Max reasoning separately from model selection without waiting for discovery. Preserve provider-specific limits, pricing, and defaults, and send explicit zero reasoning when Off is selected.
- Update the extension and in-app announcement together for Alpha 3.2.15.

## 3.2.14

### Patch Changes

- Restore Amazon Bedrock and Sign in with ChatGPT, add native Meta, and keep curated provider catalogs focused on frontier and very near-frontier models.
- Choose models and reasoning separately without setup discovery delays; preserve exact saved selections and report retired models explicitly.
- Keep model selections consistent across delegated work and account for Bedrock's default Claude route and cache usage correctly.
- Join canceled ChatGPT sign-in workers during logout, account reset, and shutdown; prevent Meta and ChatGPT requests from inheriting API-project routing metadata.
- Refresh Alpha's wolf branding and preserve buffered settings while removing unused context setters and obsolete model-migration scaffolding.
- Package verified downloads for Windows, macOS, and Linux on x64 and ARM64, retain third-party notices, and reject release tags that point to another commit.
- Preserve explicit evaluator execution identity and opt-in capture, prevent private baseline copies from racing Git maintenance, and update the query serializer for GHSA-6pq8-jhm2-2vcw.
- Update the extension and in-app announcement together for Alpha 3.2.14. VS Code 1.125.0 remains the minimum; exact 1.138.0 remains the reference host.

## 3.2.13

### Patch Changes

- Complete the Alpha naming cleanup across configuration paths, credentials, runtime state, shared contracts, public exports, prompts, developer tools, and UI.
- Open and focus the Alpha composer when New Chat is invoked from a keyboard shortcut or command, including while editor search is open.
- Isolate automated editor homes from the build toolchain and keep release maintenance separate from cleanup development.
- Update the extension and in-app announcement together for Alpha 3.2.13. Windows x64 packaging, the VS Code 1.125.0 minimum, and exact 1.138.0 reference host remain unchanged.

### Compatibility Notes

- This release uses Alpha-only configuration paths, credential keys, serialized fields, and public exports. Previous naming aliases are no longer read automatically.
- Configure a fresh editor profile and provider credentials. Keep the previous release profile and VSIX available for existing saved data; reverting source does not restore editor data.

## 3.2.12

### Patch Changes

- Steer queued messages in FIFO order while preserving unsent text and images, and keep keyboard commands attached to the focused chat.
- Navigate older and newer saved chats in a stable workspace history, including chats that are no longer loaded.
- Cycle Ask, Auto, and Full Access with the existing acknowledgment, and wait indefinitely for question answers by default with an optional saved delay.
- Keep Mermaid diagrams readable in chat, open vector previews with native editor zoom controls, and preserve source-dialog focus and PNG export.
- Clarify native batching for independent read-only tool calls without changing execution policy or approval boundaries.
- Protect evaluator assertion state from candidate instrumentation and allow filesystem-heavy evaluator fixtures sufficient bounded execution time.
- Update the extension and in-app announcement together for Alpha 3.2.12. Windows x64 packaging, the VS Code 1.125.0 minimum, and exact 1.138.0 reference host remain unchanged.

## 3.2.11

### Patch Changes

- Update networking, URI parsing, HTTP body parsing, and test serialization dependencies for current security fixes.
- Reject oversized schema collections before parsing their elements, with a compatibility backport for the existing Zod schemas.
- Retain process-tree cleanup ownership after a helper exits, including cancellation while descendants are still running.
- Update the extension and in-app announcement together while retaining the Windows-only download filename and supported VS Code hosts.

## 3.2.10

### Patch Changes

- Add optional local memories with separate use and background-generation controls, scoped memory tools, citations, and reset support.
- Restore curated frontier-model choices across native providers and preserve exact Copilot model and supported reasoning selections.
- Preserve conversation continuity and captured execution settings through follow-ups, recovery, compaction, and reloads.
- Reduce repeated startup, settings, Copilot model discovery, and completed-chat rendering work, and shrink bundled PDF readers and parser assets.
- Harden protected-command and browser approvals, cancellation, process cleanup, managed-agent mutation tracking, and concurrent conversation delivery.
- Preserve concurrent configuration changes and store custom request headers securely; protect memory publication from unsaved edits.
- Improve scheduled-task durability and timezone recurrence, ticket recovery, indexing containment, and MCP configuration and catalog consistency.
- Remove retired text-to-speech controls and dependencies while retaining notification sounds, and remove superseded internal reports.
- Keep Windows x64 package verification and restore the historical `alpha-<version>.vsix` download filename and `Alpha VSIX v<version> (<commit>)` release title.
- Repair release workflow validation and patch test tooling while retaining strict host and evaluator gates.
- Version evaluator fixtures and calibration without reusing old measurements, and preserve grading failures and timeout ownership.
- Update the extension version and in-app release announcement together for Alpha 3.2.10. VS Code 1.125.0 remains the minimum; exact 1.138.0 remains the reference host.

## 3.2.9

### Patch Changes

- Integrate completed Worker changes automatically after their existing approvals, with review retained for conflicts, partial results, or reduced authority.
- Harden subagent admission, cancellation, shutdown, budget boundaries, completion recovery, and follow-up delivery.
- Keep long chats responsive by bounding mounted transcript rows, lifecycle update payloads, and syntax highlighting for large code blocks.
- Restore webview controls reliably after compaction and view replacement, and report bounded webview error diagnostics.
- Update Copilot model aliases and Claude reasoning controls while preserving the minimum-host fallback.
- Add Decision and Review ticket types across native tools, storage, and the Tickets UI.
- Update the extension version and in-app release announcement together for Alpha 3.2.9. Windows x64 packaging, the VS Code 1.125.0 minimum, and the exact 1.138.0 reference host remain unchanged.

## 3.2.8

### Patch Changes

- Open captured file diffs from Review and per-file change counts, and keep diff requests available during compaction.
- Show visible feedback when a diff cannot open, support long file paths, and retain inline review for older or large change sets.
- Initialize each chat once and share concurrent configuration loads while preserving invalidation and retry behavior.
- Load document readers, code highlighting, and error details when needed to reduce repeated startup work.
- Update the extension version and in-app release announcement together for Alpha 3.2.8. Windows x64 packaging, the VS Code 1.125.0 minimum, and the exact 1.138.0 reference host remain unchanged.

### Validation Notes

- Focused startup and diff regressions, type checks, and the exact VS Code 1.138.0 smoke gate passed locally. Release CI validates the final versioned source and package separately.
- The local exact VS Code 1.125.0 compatibility launch was blocked by the global Windows VS Code update lock before extension activation; no passing minimum-host result is claimed.

## 3.2.7

### Patch Changes

- Reduce repeated setup work during task creation and keep the initial prompt visible and recoverable while a task starts.
- Move command-output regular expressions into bounded workers and fold repeated file-tracking metadata to keep the extension host responsive.
- Retain scheduled-command ownership until process-tree cleanup and output settlement finish, and preserve captured command timeout and cancellation policy.
- Share task admission across chat surfaces, join in-flight creation during disposal, and publish managed completion after durable Apply and verification settlement.
- Preserve final provider text, cache-write usage, retry metadata, and distinct failed or interrupted history turns.
- Isolate custom-tool catalogs by captured workspace and retain immutable, bounded tool generations across edits and refreshes.
- Protect concurrent skill edits through versioned host writes and validate managed-worker artifact references before reading, applying, or discarding changes.
- Keep image drafts and lifecycle updates attached to their originating task, and cancel obsolete Ticket mention searches.
- Publish platform-specific extension packages and defer optional local indexing initialization so unavailable native bindings do not prevent core activation.
- Require complete test selection and validated benchmark evidence before accepting release and promotion results.
- Parse VSIX platform metadata as XML so comments, CDATA, malformed markup, and misplaced identity tags cannot satisfy package verification.
- Update MCP and HTTP redirect dependencies to prevent cross-origin credential forwarding, retain same-origin redirect support, and patch development tooling advisories.
- Disable background JavaScript compilation in custom-tool compiler subprocesses to avoid Node's documented shutdown deadlock.
- Update the extension version and in-app release announcement together for Alpha 3.2.7. VS Code 1.125.0 remains the minimum; exact 1.138.0 remains the reference host.

### Validation Notes

- The implementation candidate passed 14,887 extension tests, 246 reusable-core tests, 2,461 webview tests, 567 offline evaluator tests, and 4,814 managed-agent certification tests. Exact 1.138.0 smoke, 1.125.0 compatibility, and four managed-agent host suites also passed. Release CI validates the final versioned source and packages separately.
- Live/manual acceptance and the remaining gateway-transport and PTY exit-confirmation work are documented in the implementation report. Intel macOS supports core features and Qdrant indexing; this LanceDB version has no Intel macOS native binding.

## 3.2.6

### Patch Changes

- Restore installation support for VS Code 1.125 and newer by setting the minimum editor version to `^1.125.0`.
- Compile the extension against the VS Code 1.125 stable API while retaining exact VS Code 1.138.0 as the primary release test host.
- Validate the minimum editor separately so a reference-host upgrade does not unnecessarily block older installations.
- Update the extension version and in-app release announcement together for Alpha 3.2.6.

## 3.2.5

### Patch Changes

- Move the extension compatibility and automated release gates to exact VS Code 1.138.0.
- Keep sub-agent updates, reviews, queued steering, cancellation, and task completion consistent across chat surfaces.
- Keep managed editing checkouts physically short when storage uses a junction to a long path, including on current Git for Windows.
- Restore editor chats and drafts after reloads, and persist transcript updates atomically.
- Retain invalid saved provider profiles, preserve stable selections through imports and repairs, and report unavailable profiles explicitly.
- Cancel prompt previews safely and prevent late responses from overwriting newer requests or settings edits.
- Reduce repeated work when projecting chat metadata and matching file-change previews.
- Add bounded lifecycle diagnostics, require an actual Copilot setup request, and close evaluator database and Redis resources on exit.
- Allow governed task runs to disable optional presentation model calls before dispatch while preserving ordinary interactive behavior.
- Update the extension version and in-app release announcement together for Alpha 3.2.5.

### Validation Notes

- The preceding candidate passed 18,011 deterministic tests, exact VS Code 1.138.0 contract gates, and eight installed-package checks. Release CI validates the final versioned source and package separately.
- Live Copilot acceptance still requires a successful actual-completion setup check. The native history hover investigation and eight manual managed-agent integration rows remain open.

## 3.2.4

### Patch Changes

- Preserve Copilot thinking state and ordered provider history across requests, persistence, and reloads.
- Make conversation rewinds durable and recover eligible interrupted read-only turns without replaying completed tools.
- Retain context when switching to a smaller model and carry committed partial answers into sub-agent context.
- Make instruction loading and explicit skill selection reliable, and bundle the review-agent skill.
- Preserve literal native command text through policy checks and execution, and reject stale turn command admission.
- Keep queued steering, follow-up delivery, and stop ownership consistent across task surfaces.
- Update the extension version and in-app release announcement together for Alpha 3.2.4.

## 3.2.3

### Patch Changes

- Stabilize ticket mention previews and long-message overflow, keeping chat layouts steady while composing.
- Integrate thread orchestration and improve task titles, chat delivery, follow-ups, and history recovery.
- Remove dormant code and refresh repository guidance while preserving the shared extension runtime.
- Update the extension version and in-app release announcement together for Alpha 3.2.3.

## 3.2.2

### Patch Changes

- Reduce extension and webview startup work, load diagrams and provider setup when needed, and avoid unnecessary settings and collapsed-history rendering.
- Shorten model-request and command preparation by sharing pending discovery, overlapping independent instruction reads, and avoiding redundant history and settings projections.
- Keep follow-up prompts moving after lifecycle failures, answer API-error and mistake-limit recovery prompts, and admit follow-ups while reopened chats finish restoring.
- Preserve consecutive prompts and task-owned drafts across acknowledgements and task switches, and prevent obsolete navigation from restoring an older selection.
- Preserve terminal output preview preferences across settings hydration and unrelated saves, and coalesce skill refreshes without losing newer changes after a failed scan.
- Keep ticket mentions and long-message previews stable at the six-line cutoff, preventing highlight flicker and repeated chat layout jumps.
- Update the extension version and in-app release announcement together for Alpha 3.2.2.

## 3.2.1

### Patch Changes

- Show compact recent chats on New Chat, switch between chats, and preserve custom chat names across reloads.
- Move sidebar actions into the native Alpha toolbar and align chat history, selectors, context details, and sub-agent controls with consistent typography and spacing.
- Add Copy and Edit actions to user messages and keep the Send button visible when it is disabled.
- Preserve opened and closed change-review sections during updates, start multi-file review with only the bottom file open, and center a compact sub-agent menu above the composer.
- Allow sub-agents to launch in folders without an existing Git repository using Alpha-owned private Git metadata, preserving scoped isolation, approvals, and recovery.

## 3.2.0

### Minor Changes

- Align task continuation, cancellation, recovery, and completion with the shared agent lifecycle, preserving context and durable results across reloads.
- Preserve ordered provider responses, reasoning state, tool outcomes, command sessions, and bounded output through retries and interruptions.
- Strengthen managed-agent ownership, delegated-task cleanup, progress delivery, and question and plan handoffs.
- Integrate instruction discovery, skills, lifecycle hooks, MCP media, and image validation with the existing TypeScript harness.
- Retain Alpha Tickets, HTML previews, scheduled tasks, and existing execution protections while expanding deterministic and exact VS Code 1.125.0 coverage.
- Update the extension version and in-app release announcement together for Alpha 3.2.0.

## 3.1.12

### Patch Changes

- Preserve tool outcomes, effect boundaries, approval identities, and hashed pending receipt reservations in diagnostic evidence, with explicit truncation and incomplete-history reporting.
- Distinguish failed, denied, cancelled, and unknown tool outcomes in the Incidents dashboard, and exclude incomplete or indeterminate turns from the positive filter.
- Observe failures in ordinary incident investigations and request a concise incident summary with an evidence-grounded follow-up prompt.
- Reuse unchanged Alpha Tickets search records, improve suggestion ranking, and reduce the chat composer's search delay while preserving bounded caching, cancellation, and external-edit detection.
- Update the extension version and in-app release announcement together for Alpha 3.1.12.

## 3.1.11

### Patch Changes

- Deliver sub-agent results automatically and preserve sender-attributed messages through continuation, interruption, cancellation, and reload.
- Commit delegated-task summaries before publishing them, recover interrupted follow-up launches, and retain approval responses safely through storage failures.
- Persist task goals and preserve usage accounting across delegated work, provider retries, and resumed tasks.
- Restore Agents settings and keep profile, approval, reasoning, and provider controls consistent with saved preferences.
- Reject persistent approval prefixes for Windows launchers on every host while preserving each shell's substitution rules.
- Present questions one at a time with keyboard navigation, retained custom answers, and readable completed-answer receipts.
- Add a preference for automatic steering versus queued messages while preserving explicit steering and pending approvals.
- Refresh chat activity indicators and alignment with theme, high-contrast, and reduced-motion support.
- Preserve provider message phases and cancellation history, collect complete bounded MCP catalogs, and honor explicit-only skills.
- Update the extension and in-app release announcement together, with expanded deterministic and exact VS Code 1.125.0 coverage.

## 3.1.10

### Patch Changes

- Release task-storage ownership automatically when an Alpha process exits, so interrupted sessions do not leave a permanent lock.
- Publish transaction metadata atomically and recover abandoned locks from older versions when no other host may own them, preserving task history and active-writer protection.
- Keep completed transactions and task initialization successful when leftover metadata cleanup fails, while preserving real operation and persistence errors.
- Explain task-storage contention and recovery with actionable Resume guidance.
- Add deterministic crash, cleanup, and exact VS Code 1.125.0 regressions, including a recovered task reaching the model and completing.

## 3.1.9

### Patch Changes

- Refresh saved-code indexing with quiet-window batching, cancellation-safe processing, and atomic per-file LanceDB updates while reusing unchanged embedding inputs.
- Keep codebase search available while embeddings catch up, validate snippets against current saved source, and explain incomplete search coverage.
- Prioritize search and edited-file embedding requests with bounded concurrency, shared rate-limit pacing, and provider cooldowns.
- Make Send and Enter steer eligible active conversations promptly while preserving explicit queueing, approval boundaries, and durable input receipts.
- Improve provider retry advice and cancellation of stalled streams and pending tool dispatch without losing ordered tool results.
- Show clearer activity in recent chats and refresh the in-app release announcement for this version.
- Strengthen portable IPC, test discovery, large tool-argument persistence, and exact VS Code 1.125.0 coverage.

## 3.1.8

### Patch Changes

- Fix multiline chat input clipping and scrolling on VS Code 1.125.0.
- Restore Gemini codebase indexing with bounded multi-input batches and a dedicated indexing credential.
- Improve embedding rate-limit recovery and cancellation, and preserve computed vectors across storage retries.
- Start audited command reads from absolute and nested workspace paths while the model response is still streaming.
- Publish command output after the assistant response is durably saved, preserving ordered results through cancellation and retries.
- Expand exact-host feature coverage, scheduled-task contracts, packaging checks, and portable Windows, Linux, and macOS test fixtures.

## 3.1.7

### Patch Changes

- Add Windows hotkeys for new tasks, send and steer, reasoning minus/plus, previous/next task, and next task needing input.
- Fix shortcut dispatch from the sidebar composer and route commands to the focused Alpha view when an editor tab is also open.
- Preserve durable input receipts, queued messages, composer drafts, and pending approvals during steering and task navigation.
- Verify the Windows shortcuts with actual keypresses in VS Code 1.125.0, including sidebar and editor task selection.

## 3.1.6

### Patch Changes

- Keep managed Worker checkouts usable with current Git for Windows when extension storage paths are long, while preserving proposal recovery and owned cleanup.
- Preserve tool call and result identity across provider history replay, recovery, and context compaction.
- Align inherited instructions, skills, Plan mode, and bounded subagent context with the shared agent harness.
- Fix root-scoped subagent names, worktree recovery, provider cancellation diagnostics, and awaited telemetry cleanup.
- Improve task history actions and chat input behavior, and strengthen exact-host test fixtures and certification diagnostics.
- Retain known limitations: the small concurrent retained-state benchmark regresses, and the live core campaign passes 26 of 27 samples after verified offline regrading with a dedicated Git-disabled profile.

## 3.1.5

### Patch Changes

- Allow launch tasks to complete while owned background web or Electron applications remain running, preserving verification and process cleanup requirements.
- Fix command completion deadlocks and reduce duplicate output buffering and retained-state copying.
- Account for reasoning-summary requests in task budgets and improve provider readiness, timeout diagnostics, and command telemetry.
- Keep local credentials out of evaluator images and fix fresh database and Redis configuration.
- Protect original benchmark acceptance checks, normalize fixture digests across platforms, and require current execution receipts and recorded build identities.

## 3.1.4

### Patch Changes

- Harden tool approval, cancellation, task recovery, and context compaction while preserving provider state and user input.
- Improve chat and ticket workflows, and align the extension and release gates with VS Code 1.125.0.
- Require current test evidence and independent scripted task outcomes before publishing a release.

## 3.1.3

### Patch Changes

- Republish the verified queue and lifecycle fixes with a new patch version so VS Code recognizes the updated package.

## 3.1.2

### Patch Changes

- Improve managed-agent launch recovery and navigation, align the agent loop and Plan tool surface more closely with Codex CLI, add bounded recovery for search-only loops, and show a subtle active-state animation on folded command traces.

## 3.1.1

### Patch Changes

- Preserve agent progress across repeated tool calls, recover checkpoint initialization reliably, and give managed agents enough default token budget to finish multi-step work.
- Scope scheduled tasks to open VS Code workspaces, claim due runs once across windows, and scope task history to the current project.

## 3.1.0

### Major Changes

- Move turn execution onto one provider-neutral TypeScript agent engine. Canonical response items, immutable step context, structured tool transactions, bounded scheduling, and lifecycle records keep model, tool, approval, and recovery behavior consistent across providers.
- Apply the same Ask, Auto, and Full Access policy to built-in tools, MCP calls, commands, and delegated tasks. Child tasks inherit or narrow their parent's authority, and accepted tool calls keep explicit success, error, denied, or cancelled outcomes.
- Keep Alpha Tickets integrated in the agent's eager tool surface, with ticket lookup and actions available as part of ordinary work.

### Chat and review

- Fold completed command and tool activity into a compact **Worked for** section. Expand it when you need the full trace.
- Review changes from the chat with a collapsed turn summary, added and removed line counts, a **Review** action for the complete turn, and per-file diffs in the Alpha Diff editor.
- Run automatic context compaction at safe turn boundaries when the configured threshold is met, while preserving fitting history if summarization fails and keeping follow-up turns resumable.
- Remove the redundant end-of-message **New Chat** bar; start a chat from the existing top-level action.

### 3.1.0 refresh

- Route Codex-style `apply_patch` invocations through Alpha's native patch tool on Windows, and report the active shell accurately to the agent.
- Keep browser tools available for explicit browser workflows on VS Code 1.122.1, including prompts that also restrict unrelated file edits.
- Require an explicit user request before creating a separate Alpha task, and preserve matched tool results and clean completion records across multi-step turns.
- Validate checkpoint restore targets before cleanup and add exact-host task-navigation, checkpoint, and live-task reproduction coverage.
- To replace an earlier 3.1.0 VSIX, restart VS Code and reinstall this release's VSIX through **Extensions: Install from VSIX**.

## 3.0.4

### Patch Changes

- Make sub-agent approvals follow the parent task's Ask, Auto, and Full Access policy, clarify spawn and wait targets, and improve lifecycle updates in the task view.
- Keep reasoning controls available while task profiles resolve and show the selected task's effective reasoning preference.
- Reduce checkpoint startup work by excluding generated code-index data, and improve file-search handling for ignored and large workspaces.
- Improve follow-up responsiveness, task switching, Alpha ticket-tool discovery, and release verification coverage.

## 3.0.3

### Patch Changes

- Reduce task-switch and queued-message latency while preserving transcript ordering, image validation, and release-host behavior.

## 3.0.2

### Patch Changes

- Improve task lifecycle correctness, extension responsiveness, release evaluation coverage, and English-only localization maintenance.

## 3.0.1

### Patch Changes

- Reduce redundant search, skill, todo, and mutation-shaped completion work for ordinary lookup and Q&A turns.
- Add deterministic, privacy-safe paired reporting for lookup-efficiency measurements.

## 3.0.0

### Major Changes

- Add clearer Ask, Auto, and Full Access approval modes with explicit outside-workspace warnings.
- Improve checkpoint initialization and historical diff performance while preserving existing task snapshots.
- Validate the release on the exact VS Code 1.122.1 compatibility host.

## 2.1.49

### Patch Changes

- Prevent false no-progress stops for distinct successful commands outside the supported shell-inspection grammar while keeping repeated operations and failed recovery bounded.
- Return repairable final-answer verification feedback to the model without showing a terminal error before the task has stopped.
- Preserve bounded diagnostics for unavailable acceptance-check inputs across saved task reloads and clarify that check inputs must be individual workspace files.
- Add regression coverage for command progress, completion recovery, and saved receipt diagnostics, plus the corporate migration roadmap and completion investigation.
- Update the extension version, in-app version display, and release-announcement identity to 2.1.49.

## 2.1.48

### Patch Changes

- Keep automatic compaction within the configured resume budget, including the 30–35% profiles used with one-million-token context windows, and charge the tokenizer allowance only for active tokenizer work.
- Treat stale or out-of-range file-read selections as recoverable tool feedback so the model can correct the request without producing a task-level extension error.
- Record the turn-completion investigation and release a new in-app announcement for the compaction and file-reading fixes.
- Reset stale no-progress state when a long-running task receives explicit recovery, steering, or queued follow-up guidance, while keeping automatic recovery bounded.
- Treat newly passing declared acceptance checks as progress without allowing repeated unchanged checks to bypass the repetition guard.
- Allow managed-command waits up to five minutes so long-running commands do not fail schema validation when the model requests a bounded wait beyond 30 seconds.
- Update the extension and release-announcement version to 2.1.48.

## 2.1.47

### Patch Changes

- Preserve acceptance-check evidence when a task rewords a check, reorders the same input files, or uses an equivalent default working directory, preventing false completion rejections in Code and Plan modes.
- Keep saved receipt compatibility and running check results while continuing to reject failed checks and changed inputs.
- Preserve recursive file discovery in workspaces beneath directories named `tmp` or `temp`, while retaining nested ignore rules.
- Update the extension and release-announcement version to 2.1.47.

## 2.1.46

### Patch Changes

- Fix Vertex AI Gemini Embedding 2 requests by using the model's `:embedContent` endpoint through Google GenAI SDK 1.47.0 while preserving Gemini 001's existing prediction contract. Preserve routed gateway headers and token refresh behavior, and report the actual number of HTTP attempts for non-retryable embedding failures.

## 2.1.45

### Patch Changes

- Add optional acceptance checks with reusable evidence, owned background command controls, and durable task and skill context.
- Restore provider selection after task completion and improve chat message editing, restart actions, reasoning summaries, and search output.
- Improve rich HTML document rendering and file-read continuation while preserving the existing extension workflow.
- Retire the standalone Alpha CLI and its VS Code shim; new evaluation runs use the VS Code extension while historical results remain readable.
- Add exact-host and unattended live Copilot coverage for check repair, command and browser sessions, and composed skills.

## 2.1.44

### Patch Changes

- Keep background file edits out of the user's focus, tabs, and unsaved buffers while preserving diagnostics and conflict checks.
- Cancel direct saves when the task is aborted, abandoned, or superseded, so a late write cannot revive an interrupted edit.
- Return actionable directory guidance from batched file reads without turning a recoverable path mistake into a task-level error.
- Project bounded background command outcomes into the next model step, including successful, failed, cancelled, timed-out, and unknown exits.
- Add exact-host and live Copilot coverage for background editing and command outcome delivery.

## 2.1.43

### Patch Changes

- Preserve the user's file bytes during edits, including line endings, BOMs, missing final newlines, and literal replacement text.
- Return bounded file reads with truthful continuation cursors, shared batch limits, and version checks for changed files.
- Add selectable search output modes, literal matching, isolated batch outcomes, and clearer truncation diagnostics.
- Reduce redundant investigation guidance by reusing evidence, targeting known symbols, and delegating only distinct questions.
- Add live GPT-5.6 Luna coverage for file edits, reads, searches, continuation, repair, and review workflows.

## 2.1.42

### Patch Changes

- Add Preview HTML Document to the Explorer context menu for local HTML files, opening Alpha's document renderer without an active chat or source editor.
- Reuse the existing preview tab and translated command label for `.html` and `.htm` documents.
- Start storing Vertex indexing results earlier with smaller whole-file groups and up to eight continuously refilled embedding requests.
- Preserve request spacing, result order, failure draining, and whole-file replacement, with deterministic indexing performance coverage.

## 2.1.41

### Patch Changes

- Fix VS Code LM chat metadata staying at the default context window after selecting extended context.
- Use the active task's resolved input limit for the context display and percentage, with the saved selection as a fallback before live model discovery.
- Keep settings previews, provider input budgets, and chat metadata consistent when switching between standard and extended context.
- Preserve embedding provider and endpoint edits during chat state refreshes until Save or Discard.
- Restart indexing with the newly selected embedding provider after saving, while respecting the workspace indexing toggle.

## 2.1.40

### Patch Changes

- Replace the downloaded sandbox executable and Windows provisioning with command and path preflight in Alpha.
- Keep saved global `*` auto-approval for ordinary commands and scripts. Detected outside-root writes/deletes and unresolved write destinations require approval for that run, with the affected paths shown in the command card.
- Restore the saved inline/VS Code terminal choice and its settings. No per-project setup or new executable is required.
- Clarify that command/path checks are best effort and do not isolate arbitrary scripts or child processes.

## 2.1.39

### Patch Changes

- Restore saved global command auto-approval rules, including `*`, with native OS enforcement of each task's filesystem write scope.
- Install the pinned command sandbox once per user, reuse Windows setup across projects, and keep network access available for approved commands.
- Simplify terminal settings to show effective inline execution and preserve cancellation, streaming output, Windows quoting, Git, and pnpm compatibility.

## 2.1.38

### Patch Changes

- Batch independent Git and ripgrep inspections into bounded parallel runs after collecting each command's approval.
- Expand rich documents with section navigation, evidence and metric cards, scoped images, relationship diagrams, and timelines while preserving the existing responsive design and automatic document opening.
- Bundle an evidence-driven debugging skill with focused triggers and existing skill controls.
- Fix browser routing to reject local files, allow outside-workspace inspection through the existing approval policy, and require approval for outside writes and shell commands.
- Isolate TODO approvals by task, show complete GitHub action details before approval, propagate GitHub cancellation and deadlines, and preserve literal replacement text.
- Recover multiline file searches with bounded output and improve context compaction, file-change summaries, and command activity presentation.
- Retire executable modes other than Code and Plan while preserving readable saved tasks and requiring user-controlled mode changes.

## 2.1.37

### Patch Changes

- Add automatic right-group delivery for completed rich-document links while retaining explicit Open document links and keeping background or restored tasks quiet.
- Expand the HTML design kit with wider responsive layouts, rounded tables and cards, labeled status badges, compact metrics, key-value groups, and richer review/spec/report examples.
- Ensure public webview design-kit assets invalidate the build cache so the packaged and development viewers use the current kit.

## 2.1.36

### Patch Changes

- Improve chat readability with left-aligned user message text, compact previews for long pasted content, and accessible expand and collapse controls.

## 2.1.35

### Patch Changes

- Refresh dark chat with a charcoal and indigo palette, centered conversation columns, and right-aligned user bubbles with centered text.
- Preserve completed answers and independently collapsed activity traces when follow-up messages start a new turn.
- Select Copilot edit tools from the actual model family and keep model selection, captured tools, and execution consistent across retries.
- Restore Gemini 001 Vertex gateway embedding payloads and apply configured pacing to individual requests, including split batches and retries.

## 2.1.34

### Patch Changes

- Improve task execution reliability with clearer lifecycle progress, bounded tool scheduling, cancellation recovery, and expanded confidence coverage.
- Improve code search and indexing with stronger retrieval, parser/chunking, embedding, and storage behavior.
- Refresh the extension UI with compact activity traces, expandable batch file searches and code-search results, running task indicators, queue placement guides, and updated ticket/history presentation.

## 2.1.33

### Patch Changes

- Add Bug, Feature, and Improvement tags to Alpha Tickets, with type selection, filtering, and support in ticket tools.
- Refresh ticket lists and detail views with compact rows, visible type badges, and a properties sidebar.
- Separate ticket stages with clear single-line borders while preserving theme support and narrow layouts.

## 2.1.32

### Patch Changes

- Keep commands collapsed by default and fold completed activity into an expandable elapsed-time row, leaving prompts and formatted final answers visible.
- Refresh the extension's chat, file-change summaries, settings, history, and shared controls with consistent theme-aware styling.
- Automatically retry recognized Copilot empty-response failures once before requiring Continue, while preserving cancellation, partial responses, and tool approval boundaries.

## 2.1.31

### Patch Changes

- Publish the current main-v2 worktree, including the reordered extension menus and current scheduled-task/UI updates.
- Remove retired Goal Seek surfaces and documentation-only artifacts from the V2 extension package.

## 2.1.30

### Patch Changes

- Add Claude Opus 5 and Grok 4.6 to the VS Code language-model provider with Copilot-compatible reasoning and context controls.
- Forward model-specific reasoning defaults and selected context sizes through the VS Code LM request compatibility paths.

## 2.1.29

### Patch Changes

- Stop a task at the original file-receipt persistence error instead of allowing later commands to mask unresolved mutation debt.
- Add bounded settlement diagnostics and exact-host/live Copilot coverage for long HTML workflows, reloads, installation identity, and receipt recovery.
- Show interrupted completion reports as reports instead of falsely labeling them as completed tasks.

## 2.1.28

### Patch Changes

- Harden compaction and long-context recovery so hidden rewind history does not consume the active context budget.
- Preserve complete tool and reasoning history across reopen, reload, cancellation, and retry paths while preventing stale writes.
- Add deterministic and live Copilot recovery campaigns with bounded request accounting and retained evidence.

## 2.1.27

### Patch Changes

- Add live Copilot reliability campaigns covering completion-idle behavior, recovery, cancellation, and provider faults with retained evidence.
- Preserve completion-review lifecycle state when late host snapshots arrive, preventing false stalled-turn warnings after long implementations.
- Handle VS Code command-menu focus context while keeping malformed ticket targets rejected.

## 2.1.26

### Patch Changes

- Add ticket deletion to Alpha Tickets with named confirmation, revision checks, linked-task preservation, and permanent reference sequencing.
- Require manual approval for native ticket deletion and preserve drafts, focus, pagination, and search when deletion is cancelled or fails.

## 2.1.25

### Patch Changes

- Include the current main-v2 extension, agent lifecycle, persistence, tool, terminal, and UI improvements.
- Add an on-demand live Copilot development gate covering local Git workflows, refactoring, cancellation, reload, and migration with retained trace evidence.
- Harden test-profile persistence, workflow grading, and campaign evidence retention.
- Validation: ten live workflows passed on VS Code 1.136.1 with Luna/high. Exact VS Code 1.122.1 deterministic smoke checks passed; live Copilot validation on 1.122.1 remains blocked by an exception in bundled Copilot.

## 2.1.24

### Patch Changes

- Let approved commands run when bounded workspace observation is unavailable, while preserving explicit incomplete-scope reporting and cancellation semantics.
- Keep ordinary primary edits proportionate to the request instead of forcing inferred verification recipes or dependency scans.
- Repair public batch file reads and reduce lifecycle persistence amplification by coalescing compatible response fragments.

## 2.1.22

### Patch Changes

- Fix tasks incorrectly stopping as unverified after committing already-observed workspace changes, including initial commits and commands that finish in the background.
- Detect edits, additions, and deletions committed during a command through bounded Git tree comparisons, while retaining stale-snapshot checks and observation limits.

## 2.1.21

### Patch Changes

- Include the exact skill file and base directory when loading skills, including slash commands and inherited mode-specific skills, so linked references can be resolved without guessing a workspace-relative path.
- Clarify skill-relative file handling while preserving file-read approvals, ignore rules, and the selected skill's instructions.

## 2.1.20

### Patch Changes

- Route immediate follow-up answers using the current transcript boundary, including fast suggestion clicks and host-invoked replies before presentation effects settle.
- Retain all agent-harness and incremental-persistence improvements from 2.1.19.
- Align the default-model UI test with the existing shared Anthropic default contract; provider defaults are unchanged.

## 2.1.19

### Patch Changes

- Make assistant-message presentation preview-only so the canonical tool registry and scheduler own execution.
- Stabilize captured policy-scoped tool catalogs and defer discovery of large MCP tool collections.
- Reuse bounded task-scoped environment snapshots and deltas while cancelling obsolete request preflight work.
- Run eligible, automatically approved nonrecursive directory reads in bounded parallel batches, preserving policy checks, cancellation, and ordered results.
- Retain recent complete working steps during safe context compaction, including tool transactions and opaque provider state.
- Require current change-scoped verification for applicable edits and bound stagnant completion attempts while preserving ordinary answers and reviews.
- Replace duplicate full-history sidecar writes with compact durable receipts, fresh authoritative-file integrity checks, bounded persistence queues, and cleanup that still completes after a failed save.

## 2.1.18

### Patch Changes

- Add Claude Fable 5.1 to the Anthropic setup and expose Low, Medium, High, XHigh, and Max reasoning for Fable 5.1, Fable 5, Opus 5, Sonnet 5, Opus 4.8, and Opus 4.7.
- Send the selected effort with adaptive thinking for chat and single completions, defaulting unsupported saved settings to High.
- Use Sonnet 5 for new Claude setups and hide retired Claude models from new selections while retaining their saved model IDs.
- Enable Fable 5.1's thinking binding compatibility control so history edits and context compaction can discard invalidated thinking instead of failing the request.

## 2.1.17

### Patch Changes

- Add GPT-6 Astra to the OpenAI provider with selectable Low, Medium, High, XHigh, and Max reasoning levels.
- Add Gemini 3.8 Flash to the Gemini provider with selectable Low, Medium, and High thinking levels.
- Initialize both models with Medium reasoning, omit unsupported sampling parameters, and replace unsupported saved Astra reasoning settings with its default.

## 2.1.16

### Patch Changes

- Keep managed-agent completion verification available after system sleep, extension-host stalls, or transient owner-heartbeat failures by deferring stale-looking live leases for a confirmation scan.
- Recover a compromised runtime lease with a fresh fencing token only when the durable agent tree and mailbox claims still match the current host, while continuing to reject a writer after another host has recovered or adopted its work.

## 2.1.15

### Patch Changes

- Make steering interrupt the entire active model step, including provider pacing, retry waits, request preflight, and automatic context compaction, so stale work cannot admit an obsolete model call.
- Preserve composer drafts and queued messages until the extension acknowledges queue or steering admission, and keep Stop responsive while other webview operations are still running.
- Drive chat controls from task-scoped live lifecycle metadata, tolerate malformed historical request records, and show recoverable feedback when an active turn has produced no output for a while.
- Include the Windows managed-agent transaction-lock promotion retry from v2.1.14 for users upgrading from the affected v2.1.12 build.

## 2.1.14

### Patch Changes

- Retry transient Windows failures while atomically promoting the managed-agent transaction lock, preventing a disappearing competing lock from blocking completion verification.

## 2.1.13

### Patch Changes

- Open long chats promptly by presenting cached task state immediately, progressively mounting older transcript rows, and moving the expensive global refresh off the focus critical path.
- Show immediate busy feedback when opening a task and prevent duplicate task-opening requests while the selected chat loads.
- Admit completed-task follow-ups before prior lifecycle durability settles, prevent duplicate submissions, preserve truthful lifecycle ordering, and avoid redundant full-history writes.
- Share VS Code Language Model discovery across matching handlers and defer fallback token estimation until it is actually needed.

## 2.1.12

### Patch Changes

- Require `read_file` calls to include a path in the tool schema exposed to VS Code Language Models, preventing empty calls and avoidable retries.
- Show immediate progress when continuing a completed task, suppress stale new-task controls and duplicate submissions, and restore the draft if resume admission fails.
- Reuse retained task history during completed-task follow-ups to remove redundant transcript reads and writes while preserving the lifecycle finalization boundary.

## 2.1.11

### Patch Changes

- Validate the extension and VS Code Language Model contract on exact VS Code 1.122.1.
- Keep completed-task follow-ups in the same task, restore drafts after resume failures, and prevent stale streams from interfering with later turns.
- Reduce tool-call and completion latency by coalescing streaming persistence, removing fixed delays, and bounding provider-side waits.
- Harden cancellation, lifecycle persistence, checkpoint execution, dependency security, and the release regression gate.

## 2.1.10

### Patch Changes

- Keep completed model turns distinct from completed tasks so follow-up prompts continue in the current task.
- Preserve the active composer and task controls while a completion review boundary is pending, preventing submitted follow-ups from disappearing or freezing the UI.
- Mark task history complete only after the authoritative task lifecycle reports completion, including when delayed snapshots arrive out of order.

## 2.1.9

### Patch Changes

- Converge the extension agent loop on explicit turn, step, item, tool, retry, cancellation, and terminal lifecycle contracts.
- Persist deterministic tool receipts and preserve truthful failed, incomplete, and cancelled outcomes across provider and task recovery paths.
- Add joinable task cancellation with fail-closed checkpoint and Goal Seek rollback handling.

## 2.1.8

### Patch Changes

- Preserve VS Code LM stateful-response markers across tool turns so Copilot Responses models can match tool outputs to their original function calls.

## 2.1.7

### Patch Changes

- Add `xai/grok-4.6` to GCP Vertex AI through its OpenAI-compatible partner-model endpoint, with global-region metadata and Grok-specific capabilities.
- Reuse the existing Vertex project, location, gateway URL, PEM CA bundle, Helix token refresh, streaming, and per-model routing settings while preserving the native Gemini and Anthropic transports.
- Refresh an expired Helix credential once before a Grok stream starts, and cover endpoint construction, request shape, routing overrides, legacy settings, streaming, and non-streaming behavior.

## 2.1.6

### Patch Changes

- Make VS Code's live Language Model API response authoritative so account-, plan-, policy-, or window-unavailable models are never exposed as clickable choices.
- Preserve exact selectors and display names for current Copilot GPT-5.3-Codex, GPT-5.5, GPT-5.6 Luna/Sol/Terra, Anthropic Claude, Gemini, MAI, Raptor, Kimi, and Grok models while continuing to exclude Mythos.
- Correct Claude context and reasoning metadata, and offer standard versus extended / 1M context only when the selected live model advertises the larger tier.
- Add model refresh, unavailable-selection guidance, exact-selector initialization, and clearer errors for missing Copilot authentication in an Extension Development Host.
- Keep VS Code LM requests on the public VS Code 1.122.1 API, move token estimation off the generation critical path, and report the VS Code 1.128 requirement when Copilot cannot expose GPT-5.6 on an older host.
- Normalize tool and non-tool providers onto one persisted completion boundary, promote streamed assistant text in place instead of rendering a duplicate final, and let queued follow-ups continue the same task safely.
- Reduce extension/webview churn with incremental transcript, queue, and todo updates protected by independent ordering domains.

## 2.1.5

### Patch Changes

- Keep the VS Code Language Model provider selectable before account-specific discovery completes by merging live selectors into a current GitHub Copilot catalog fallback.
- Add and deduplicate current GPT-5.3-Codex, GPT-5.5, GPT-5.6 Luna/Sol/Terra, and Claude model selectors while removing the unsupported Mythos entry.
- Add explicit standard and extended context-window selection for compatible Copilot models, including the correct 200K Luna and 272K GPT-5.5/Sol/Terra standard tiers and the provider-adjusted 1M tier.

## 2.1.4

### Patch Changes

- Remove slow full-state, MCP connection, and credential-store work from the new-task submission path so a submitted task opens and starts promptly in managed corporate environments.
- Prevent stale mistake-recovery state from intercepting completion feedback, queued guidance, or otherwise productive turns, and include the failed tool and bounded error details in future recovery guidance.

## 2.1.3

### Patch Changes

- Focus ordinary user-facing mode selection on Plan and Code across chat, follow-up suggestions, slash suggestions, scheduled tasks, Goal Seek, Marketplace, and skill setup.
- Add a composer-scoped `Shift+Tab` shortcut for switching between Plan and Code, with guards for streaming, queued-message editing, composition, repeated events, and conflicting modifiers.
- Keep Code and Plan changes within the current task and provider configuration while resetting new-task drafts to Code.
- Preserve legacy and custom-mode tasks for compatibility without offering them in normal mode selectors or Settings setup.
- Keep mode configuration edits buffered in Settings until the user explicitly saves them.

## 2.1.2

### Patch Changes

- Refresh the built-in Anthropic, Gemini, OpenAI, Vertex AI, and VS Code language-model catalogs and capability metadata.
- Harden OpenAI-compatible and Vertex AI native tool-call handling across streaming and non-streaming responses.
- Keep queued steering messages scoped to the active task and preserve drafts when the task is not ready to accept them.
- Support organization-specific custom model selections without destabilizing the Settings edit buffer.

## 2.1.1

### Patch Changes

- Add model-controlled access to VS Code's integrated browser, including browser-only automatic approval for opening pages.
- Allow explicit chat requests to compact the current task context without starting a separate model turn.
- Bound unproductive recovery loops, enforce explicit-only delegation at execution time, and preserve same-task continuation.
- Replace virtualized chat scrolling with exact native scroll geometry to prevent long-conversation bottom bounce.
- Preserve the proven primary-agent loop while managed child work runs asynchronously.
- Freeze child instructions in the system layer and pass only bounded, sanitized parent context.
- Return managed child completions exactly once through native `wait_agent` tool results, including after reloads.
- Clarify blocking handoffs, background delegation, and reload-safe lifecycle controls.

## 2.1.0

### Minor Changes

- Add managed subagent lifecycle control, nested delegation, follow-up delivery, recovery, and monitoring UX.

## 2.0.7

### Patch Changes

- Eliminate end-of-chat scroll bouncing by converging bottom detection and correction on the physical scroller boundary.
- Preserve deliberate history browsing during late row measurement and nested code-block scrolling.

## 2.0.6

### Patch Changes

- Keep transcript wheel scrolling active when the pointer is over the floating bottom-navigation controls.
- Replace the full-width bottom-navigation bar with compact controls that no longer obscure completed-task output.

## 2.0.5

### Patch Changes

- Make the virtualized list the single owner of appended-message and viewport-resize following, and route streamed row growth through its built-in bottom-follow path.
- Add a 32px physical gap between the transcript scrollbar and composer while preserving the existing space below the newest message.

## 2.0.4

### Patch Changes

- Fix virtualized long chats opening away from the newest message and preserve the transcript viewport when recovery controls appear.
- Keep bottom-following stable while late Markdown, image, and row-height measurements settle without interrupting manual history browsing.

## 2.0.3

### Patch Changes

- Stabilize long-chat bottom following by coalescing streamed row-growth corrections into a single exact-bottom scroll.
- Add comfortable space beneath the latest response while preserving manual history browsing.

## 1.1.6

### Patch Changes

- [codex] Fix completed parallel task follow-up routing and refresh skill discovery from `.agents/skills`.

## 1.1.5

### Patch Changes

- [codex] Fix extension command auto-approval settings.
- [codex] Clean up GitHub Copilot Claude model handling, including Opus 4.7 reasoning support and duplicate picker entries.

## 1.1.2

### Patch Changes

- [codex] Package and publish the Alpha VSIX release for v1.1.2.

## 1.1.1

### Patch Changes

- [codex] Fix task lane mode and provider isolation when switching modes from tools or slash commands
- [codex] Ensure delegated child tasks use the provider profile mapped to the child mode
- [codex] Keep focused lane state aligned with that lane's provider settings

## 1.1.0

### Minor Changes

- [codex] Fix corporate gateway native tool event handling for orchestrator and mode delegation
- [codex] Ensure gateway streamed tool calls complete before task recovery logic runs

## 1.0.9

### Patch Changes

- [codex] Reissue the orchestrator native tool delegation fix from merged `main`
- [codex] Preserve streamed `new_task` arguments so orchestrator can create mode-specific subtasks

## 1.0.6

### Patch Changes

- [codex] Fix Orchestrator delegation recovery for mode-specific subtasks

## 1.0.5

### Patch Changes

- [codex] Fix orchestration delegation recovery loops
- Add scheduled task agents

## 1.0.4

### Patch Changes

- [codex] Fix release workflow automation

All notable changes to Alpha will be documented in this file starting from the Alpha rebrand baseline.

## Unreleased

- Reset release history for the Alpha-branded codebase.
- Removed the legacy marketing website app from the monorepo.
- Renamed internal packages to the `@alpha-code/*` scope.
- Renamed the CLI binary to `alpha`.
