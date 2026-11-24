# Browser file upload: channels, verified facts and invariants

`browser_upload` (tools/browser/upload-tool.ts) is the single entry point for putting a
session workspace file into a web page. This note records why the channels are built the
way they are, which browser facts they rest on, and how each fact is verified. The
inline source comments carry the same reasoning next to the code; this file is the
cross-module view.

## Evidence and references

- [CDP `DOM.setFileInputFiles`](https://chromedevtools.github.io/devtools-protocol/tot/DOM/#method-setFileInputFiles):
  accepts `nodeId` / `backendNodeId` / `objectId` plus file **paths**; the browser loads the
  files and dispatches `input` + `change` itself.
- [CDP `Page.setInterceptFileChooserDialog`](https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-setInterceptFileChooserDialog)
  and [`Page.fileChooserOpened`](https://chromedevtools.github.io/devtools-protocol/tot/Page/#event-fileChooserOpened):
  while interception is enabled the native dialog is not shown; the event reports the frame
  and the `backendNodeId` of the `<input type=file>` that opened the chooser.
- [chrome.downloads.download](https://developer.chrome.com/docs/extensions/reference/api/downloads#method-download):
  the only MV3 capability that writes arbitrary bytes to a known absolute path.
- [chrome.offscreen](https://developer.chrome.com/docs/extensions/reference/api/offscreen):
  one offscreen document per profile; it has a DOM, so it has `URL.createObjectURL`.
- [Event `isTrusted`](https://developer.mozilla.org/en-US/docs/Web/API/Event/isTrusted):
  script-dispatched events are never trusted and the flag cannot be forged.
- [Chrome `dom` permission](https://developer.chrome.com/docs/extensions/reference/api/dom):
  `openOrClosedShadowRoot` requires the permission. This extension does not request it, so
  injected code is blind inside closed shadow roots.

Verified on Chromium 157 (Windows) with the two real-browser probes below. A fact marked
"measured" was observed there; nothing in this document relies on reading source alone.

## Scan

`scan` reuses the shared element scan payload in `uploads` mode. Candidates are admitted
widely (every button, every `[role=button]`, upload/drop-named containers) and the
classification gate keeps one row per upload surface:

- Real `input[type=file]` elements always produce a row and always outrank input-less
  surfaces. They are usually hidden; hidden is the normal shape of an upload control.
- A candidate is a proxy of a file input only on structural evidence (it is the input, its
  label, contains exactly one input, or — for clickable surfaces — sits in the same compact
  upload card as exactly one input). Page-level containers (`body`, `section`, `form`, …)
  never count as a card: their text and subtree aggregate the whole page.
- Generic words are not upload semantics (`Select all`, `Browse products`, `Profile`,
  `dropdown`). Form submit buttons never become upload entries: a trusted click on one
  submits the form.
- Everything walks the composed tree, so an input inside an open shadow root is listed.
  Closed shadow roots are invisible to injected code (see `dom` permission above); only
  their host can appear.
- Delivery re-validates references for **identity only**. The shared validator used to fail
  every hidden input, which made the scan fail on any page with a hidden file input.

## set_files: a three-step ladder

Each step is tried only when the previous one cannot run. A step is never re-run once the
files may have reached the page — that would upload twice.

1. **Native direct.** The target is (or contains) a file input. Bytes become a temp file,
   then `DOM.setFileInputFiles` loads it. Measured: the page receives trusted `input` and
   `change` events, exactly as when a user picks the file.
2. **Native induction.** The target is a button or clickable shell with no input in the
   injected world's view. First the tool searches the target's subtree through the CDP DOM
   domain, which does see closed shadow roots; a unique hidden input is loaded directly,
   without any click. Otherwise it arms chooser interception, performs a **trusted** click
   and lets the page open its own chooser: `Page.fileChooserOpened` names the input, so no
   frame mapping or selector is needed. If no chooser opens, the inputs that appeared
   after the click are adopted (the before/after diff); several candidates without a
   top-layer tie-breaker are reported as ambiguous rather than guessed.
3. **Injection.** Bytes are chunked into the page and assembled into `File` objects; the
   input is assigned, read back **before** any event is dispatched, then `input`/`change`
   are dispatched. A drop-only surface receives `dragenter` → `dragover` → `drop`.

`confirm=true` (privacy-sensitive) always uses step 3: the file never touches the download
directory.

### Why the trusted click matters

Measured: a synthetic `input.click()` does not open a file chooser (no user activation);
a CDP `Input.dispatchMouseEvent` click does. Induction therefore uses the same shared
trusted-click code as `browser_interact(trusted=true)`, with chooser interception armed
first so no OS dialog is ever left on screen. Interception is always disarmed on exit; a
chooser that was opened but not fulfilled is cancelled first so the page gets its `cancel`
event.

### Why the temp file goes through an offscreen document

Measured: an MV3 service worker has neither `URL.createObjectURL` nor `Worker`. The staging
module sends the Blob over a `BroadcastChannel` to the shared offscreen document, which
returns a `blob:` URL for `chrome.downloads.download`. If the offscreen host is unavailable,
files up to 16 MB fall back to a data URL; larger files report that staging is unavailable
and the load falls back to injection.

### File-name discipline

The site sees the basename of the staged path, so it must equal the workspace file name
character for character. Measured: `chrome.downloads` rejects names with forbidden
characters, a leading dot, a trailing dot or space, Windows device names and `.lnk`; a Blob
whose type is not `application/octet-stream` gets its extension rewritten by MIME type
(empty → `.txt`, `application/x-tar` → `.tar`); a same-named leftover becomes
`name (1).ext`. Staging therefore validates the name up front, always uses octet-stream,
erases the extension's own stale entry before downloading, and verifies the basename after
completion. Any mismatch abandons the native channel; injection preserves the name always.

## Invariants

- Parameter and workspace validation runs before any page access: a mistyped path never
  leaves a click or a staged file behind.
- `outcome` reports what happened: `not_dispatched` (nothing reached the page — fix and
  retry), `unknown` (the page was touched — observe first, never replay blindly),
  `files_set`, `files_dropped`. Errors carry `errorKind` and `cause { errorCode, phase }`.
- A page that clears the input after reading the `change` event is normal
  (`readback: cleared_by_page`), not a failure.
- Temp files are deleted and erased from download history on every exit path, including
  cancellation and thrown errors.
- Frame mapping from extension frame IDs to CDP frame IDs is by URL chain and must be
  unique; an ambiguous chain refuses rather than guesses. The located input's id, name,
  accept and multiple attributes are cross-checked before anything is loaded.
- `DOM.setFileInputFiles` does not validate paths, silently truncates multiple files to the
  first on a single-select input, and treats `files: []` as a no-op (measured). The tool
  checks `multiple` first and reads names and sizes back after loading.
- Injected payloads must be self-contained. `tests/tools/injected-payload-audit.ts` parses
  each payload and fails on any free identifier that is not a page global; evaluating the
  serialized function alone does not catch module-level references.

## Limits

- Out-of-process frames (cross-site iframes) are not reachable from the page's debugger
  session: native loading is unavailable there and the tool falls back to injection,
  reporting `FRAME_UNREACHABLE`.
- A chooser opened through the File System Access API has no input node and cannot be
  filled; the tool cancels it and reports `PICKER_UNSUPPORTED`.
- Real drag-and-drop from the OS cannot be reproduced: `Input.dispatchDragEvent` does not
  attach files without file access. Drop-only surfaces always use synthetic events.
- With "Ask where to save each file before downloading" enabled, staging fails fast with
  `STAGING_PROMPT_LIKELY` and the load falls back to injection.

## Verification

- `npm run test:tools` — unit and contract coverage (classification, resolver, staging
  state machine, CDP mechanics, host flows, approval gating).
- `npm run test:upload-browser` — the real tool bundle against real Chromium: scan across
  frames and shadow DOM, native direct loads (visible, hidden, multi-file, non-ASCII names,
  open and closed shadow roots, child and grandchild frames), trusted-click induction via
  chooser interception, lazy-input adoption, drop fallback, out-of-process frame fallback,
  privacy mode and failure classification, with trusted-event evidence from the page.
- `npm run test:upload-staging-browser` — the real staging module and offscreen host inside
  a throwaway MV3 extension: service worker capabilities, verbatim names, 20 MB files,
  stale-copy recovery, up-front refusal, cleanup, and the save-prompt setting.
