# Basic PDF: Tauri shell

The Rust / WebView2 shell for Basic PDF. It hosts the renderer (`index.html` + `src/*`) and owns all native OS access.

## Prerequisites

- Rust (stable, `x86_64-pc-windows-msvc`) with `cargo` on `PATH`
- Visual Studio 2022 Build Tools with the C++ workload and a Windows SDK
- WebView2 runtime (ships with Windows 11)
- `npm install` in the repo root (the renderer's libraries are copied from `node_modules`)

## Build and run

From the repo root:

```bash
npm start
```

```bash
npm run build
```

These run `tauri dev` and `tauri build`. The Tauri CLI is a dev dependency (`@tauri-apps/cli`), so they need no separate install. `npm start` holds the terminal while the app is open; Ctrl+C there closes the app.

`npm run build` writes the NSIS installer to `src-tauri/target/release/bundle/nsis/` as `Basic PDF_<version>_x64-setup.exe` (about 3.4 MiB). The version comes from `tauri.conf.json`.

### Feedback key

Help → Send Feedback needs an app key from barrven.com (created in its admin portal under Feedback → App keys). Set it in the environment of the shell that runs `npm run build`; it is compiled into the shell and never stored in this repository:

```powershell
$env:BASIC_PDF_FEEDBACK_KEY = 'bvfk_...'
npm run build
```

A build without it works normally, but its feedback dialog says it can't send. `BASIC_PDF_FEEDBACK_URL` points a build at another server for testing.

Both commands first run `scripts/assemble-frontend.mjs`. After editing anything in `src/` or `index.html`, re-run the command so the assembled copy is refreshed. Under `npm start` the CLI serves that copy from a local dev server (normally `http://127.0.0.1:1430`) and rebuilds the shell when a file under `src-tauri/` changes; a built app serves it from `tauri.localhost`. The window's navigation guard in `src/lib.rs` allows exactly those two origins.

## Layout

| File | Role |
|---|---|
| `src/lib.rs` | The shell: file dialogs, file read/write, context menu, settings store, theme, About info, unsaved-changes prompts (close and in-app), reveal-in-folder, native confirm, PDF path from argv, frameless-window commands |
| `src/signing.rs` | Signing identities (self-signed generation, PFX import, DPAPI-protected storage) and `sign_pdf`: builds the CMS/CAdES SignedData and patches `/ByteRange` + `/Contents`. Has unit tests (`cargo test --lib`) |
| `src/bridge.js` | Injected before any page script. Defines `window.nativeAPI` on top of Tauri's `invoke`, and draws the minimize / maximize / close buttons inside `#window-controls-spacer` |
| `scripts/assemble-frontend.mjs` | Builds `frontend-dist/`, the folder Tauri embeds |
| `tauri.conf.json`, `capabilities/default.json` | App config, NSIS target, `.pdf` file association |

`target/`, `frontend-dist/` and `gen/` are build output and are git-ignored.

## How the frontend is assembled

The renderer has no bundler and imports pdf.js and pdf-lib from `../node_modules/...`. The Tauri CLI refuses a frontend folder that contains a `node_modules` directory, so the assembly script:

1. copies `index.html`, `icon.png` and `src/` into `frontend-dist/`;
2. copies only the library files the renderer loads into `frontend-dist/vendor/`;
3. rewrites `../node_modules/` to `../vendor/` in the copied JS;
4. widens `connect-src` in the copied `index.html` CSP to allow Tauri's IPC (`ipc:` and `http://ipc.localhost`).

The originals are never modified. If the renderer starts importing another library file, add it to `COPIES` in the script.

## `window.nativeAPI` to Tauri commands

| `window.nativeAPI` | Tauri command(s) |
|---|---|
| `openFile` | `pick_open_file` + `read_file_bytes` |
| `openFileBytes` | `read_file_bytes` (raw binary response) |
| `saveFile` | `save_file` (raw body, path in the `x-path` header) |
| `saveFileAs` | `pick_save_path` + `save_file` |
| `showContextMenu` | `show_context_menu` (native popup) |
| `getStoreValue` / `setStoreValue` | `store_get` / `store_set` |
| `setDirty` | `set_dirty` + the `CloseRequested` prompt |
| `getTheme` / `setTheme` / `onThemeUpdated` | `get_theme` / `set_theme` / `theme-updated` event |
| `getAppInfo` | `get_app_info` |
| `revealInFolder` | `reveal_in_folder` (selects the file in Explorer) |
| `promptUnsaved` | `prompt_unsaved` (native Save / Don't save / Cancel; resolves `"save"`, `"discard"` or `"cancel"`) |
| `confirm` | `confirm_action` (native OK / Cancel with a custom OK label) |
| `listIdentities` / `removeIdentity` | `list_identities` / `remove_identity` |
| `generateSelfSignedIdentity` / `importIdentity` | `generate_self_signed_identity` / `import_identity` (PFX bytes and password; the password is not stored) |
| `signPdf` | `sign_pdf` (raw PDF bytes in, signed bytes out, identity id in a header) |
| `onOpenPath` | `take_pending_open_path` (pulled when the callback is registered) |
| caption buttons and title-bar drag | `window_minimize`, `window_toggle_maximize`, `window_is_maximized`, `window_close`, `window_start_drag` |

## Signing

- Identities live in `identities.json` in the app config folder. Each record's key material (PKCS#8 key and certificate chain) is protected with Windows DPAPI (`CryptProtectData`) and only decrypted inside `sign_pdf`. Protected storage is Windows-only; other platforms return an error.
- The renderer reserves a placeholder (`/ByteRange [ 0 1234567890 1234567890 1234567890 ]` and a 12288-byte zero-filled `/Contents`) and saves without object streams; `sign_pdf` finds the placeholder by that exact text, hashes everything outside `/Contents`, and writes the CMS blob in. The placeholder text must match `src/pdf-signature.js`; a test in `test/contracts.test.mjs` checks it.
- Dependencies are compiled at `opt-level = 3` even in dev builds, because pure-Rust crypto is too slow unoptimised. The first `npm start` after pulling is therefore slower.

## Tests

```bash
npm run test:rust    # assembles frontend-dist, then cargo test --lib
```

`tauri::generate_context!()` in `src/lib.rs` refuses to compile when `frontend-dist/` is missing. That folder is git-ignored build output, so the npm script builds it before Cargo.

Covers P-256 and RSA signing (verified structurally), PFX import, the DPAPI round-trip, signing a renderer-built PDF, and rejecting a PDF with no placeholder. The renderer's tests are in `test/`.

## Behaviour notes

- **Settings location.** Settings are stored in `%APPDATA%/com.barrven.basic-pdf/basic-pdf.json`. On first run, if that file does not exist, settings left by the earlier Electron-based releases in `%APPDATA%/Basic PDF/basic-pdf.json` are imported (signature library, theme, last folder).
- **Platforms.** Only the Windows NSIS installer is configured and tested. macOS and Linux bundles are not set up.
- **Title bar.** The window is frameless and the caption buttons are HTML. Hovering the maximize button does not show the Windows 11 snap-layout flyout.
- **File drops.** Tauri's native file-drop handler is disabled because it breaks HTML5 drag-and-drop on Windows (thumbnail reordering, signature upload). Dragging a PDF onto the window is therefore not handled by the shell.

## Not yet verified

- Running the installer, and the `.pdf` association after install.
- Dragging the window by the title bar with a real mouse.
- Completing Save As through the native dialog (the dialog opens; the write path behind it is tested).
- `theme-updated` when the OS theme changes while the preference is "system".
- Signatures, drag-reorder, find, highlight and redaction clicked through in the Tauri window.
- Cryptographic signing over real IPC, and how Adobe Reader or `pdfsig` display the result (the CMS was verified with OpenSSL only).
- The native unsaved-changes and confirm dialogs on every path (open another file, close file, remove an identity).
- Large PDFs.
