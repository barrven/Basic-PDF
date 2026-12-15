# Basic PDF 4.0.0: change notes

Released in 4.0.0 (previous release: 3.1.3). This is a major release: Basic PDF can now read scanned pages, edit a page's existing text, open password-protected files and check digital signatures.

## New

- **Recognize text on scanned pages (Edit > Recognize Text (OCR)).** Image-only pages become selectable, searchable and highlightable, and the recognized text is saved into the PDF as invisible text. It runs entirely on your computer with a bundled English model, so no page image leaves the machine. Pages that already have text are left alone. A progress overlay shows each page and can be cancelled, keeping the pages already done. Opening a file that looks scanned shows a notice pointing at the menu item.
- **Edit text (Markup ribbon > Edit text).** Click any line of text on a page, including OCR'd scans, retype it, and press Enter or click away to keep it (Esc cancels). On save the original characters are removed from the page, not just painted over, and the new text is drawn in the closest matching standard font, size and colour, so the rest of the line stays where it was. Undo and redo work as usual. Where the original text can't be removed (scans and some embedded fonts), the line is covered with its background colour instead.
- **Password-protected PDFs.** Files protected with a password (RC4 40/128-bit, AES-128, AES-256) now open after a password prompt, which asks again after a wrong password. Files with only an owner password open without a prompt. Saving keeps the same passwords and restrictions. The author's permissions (page changes, comments, form filling, printing, copying text) are respected unless you opened the file with the owner password.
- **Signature checking (File > Signatures and Security…).** Existing digital signatures are verified when a file opens: the document's bytes, the signer's signature and, on Windows, the certificate chain. A banner sums up the result, and the panel lists each signature with signer, time, reason, issuer and whether the document changed after it was signed.
- **Signatures stay valid when you fill a signed form.** If the only edits are form entries and at most one new digital signature, the save is appended to the original file, so earlier signatures remain valid. Any other edit to a signed file asks first, then clears the old signature fields rather than leaving broken signatures.
- **Form formatting and validation like Acrobat.** Fields that the form's author set up with a format now follow it:
  - Dates and times are corrected to the field's format when you leave the field (for example `12/14/26`, `Dec 14 2026` or `2026-12-14` become `12/14/2026`). Impossible dates are rejected, and empty date fields show the expected format.
  - Numbers, currency and percentages get the right decimals, separators, currency sign and negative style. Letters are refused as you type.
  - ZIP, ZIP+4, phone number, SSN and custom masks are applied.
  - Values outside the allowed range are rejected with a message explaining why, and the previous value comes back.
  - Required fields are outlined in red while empty.
  - Calculated totals now read currency and percentage fields correctly.

- **XFA forms.** Forms made with Adobe LiveCycle Designer (such as many government forms) used to show only a "Please wait..." page. Basic PDF now shows the form itself, lets you fill in its fields (with undo), print it, and save the entries back into the file. Its signature boxes show their captions and a **Click to sign** button that signs the form with one of your signing identities when you save. Saving appends to the original file, so the form's signatures are kept. Other edits (pages, stamps, markup, highlights, OCR) are turned off for these files, and the form's own scripts, such as calculated totals or "add row" buttons, don't run.

## Fixed

- **Rotating a page now moves its stamps, highlights, redactions and drawings with it.** Before, they stayed put, so a redaction box could end up over blank space and the text under it was saved in the clear.
- **Edits made while a save was running are no longer marked as saved.** Closing the window after such an edit now prompts as it should.
- **A redaction that could not be flattened no longer saves silently.** The save now ends with an error naming the affected pages, because their text is still extractable.
- **Placed signature stamps can be selected, resized and deleted again.** Clicking a stamp now selects it (outline and corner handles); drag a handle to resize it, and press Delete or right-click it and choose **Delete signature** to remove it.
- **Add Signature on an XFA form no longer leaves a stuck stamp at the top of the page** that followed you into every file you opened next. On an XFA form it now tells you to use the form's own signature box instead.

## Security

- `ecdsa` 0.17.0 → 0.17.1 (RUSTSEC-2026-0675). The app only uses P-256, which the bug does not affect.
- Tauri 2.12 → 2.13 and a refresh of the Rust lockfile, which clears the three advisories the weekly audit reported (issues #11, #12, #13). None of them affected the Windows app, because the crates were either part of Tauri's Linux (GTK) stack or listed in the lockfile without being built:
  - `glib` 0.18 → 0.22 (RUSTSEC-2024-0429, unsound iterator).
  - `proc-macro-error` removed (RUSTSEC-2024-0370, unmaintained).
  - `chrono` removed (RUSTSEC-2026-0543, unmaintained).
- `serde` 1.0.229, which was yanked, → 1.0.230.

## Notes

- Nothing in a PDF's JavaScript is run. Form formats, validation and calculations are recognised from the standard Acrobat functions and applied by the app.
- The installer is about 7 MB larger because of the bundled OCR engine and English model.
- Not yet supported: timestamp and revocation checks for signatures, certificate-protected PDFs, changing or removing a password, multi-line text editing, and non-Latin characters in edited text.

## Pull requests

| PR | Summary |
|----|---------|
| #6 | Fix overlays on rotated pages, edits lost during save, silent redaction fallback (plus `ecdsa` update) |
| #7 | Add OCR for scanned pages (bundled Tesseract, offline) |
| #8 | Format and validate form fields like Acrobat (dates, numbers, phone, ranges) |
| #9 | Add Edit text: change a page's existing text |
| #10 | Open password-protected PDFs and keep existing signatures valid |
| #16 | Update Tauri to 2.13 and the Rust lockfile to clear the `glib`, `proc-macro-error` and `chrono` advisories |
