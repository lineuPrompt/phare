# Android: transaction export through the share sheet

**Filed** 2026-11-25, from the Android launch-prep read. Not fixed: the code is
in the deletion flow (`apps/mobile/src/components/DeleteAccountSection.tsx`),
which needs diagnose → approval (CLAUDE.md §6).

**Status:** OPEN. Unverified on a device.

## What the code does

`exportData()` fetches the whole CSV as a string and hands it to
`Share.share({ message: csv })`.

## Three Android differences

1. **Size limit.** On Android, `message` travels as an Intent extra through
   Binder, whose transaction buffer is about 1 MB per process. A household with
   years of entries can exceed it. The share call then throws
   (`TransactionTooLargeException`), which the code catches and shows as
   `deletion.exportFailed`. Visible, not silent, but the person can't get their
   data out of the app before deleting. On iOS the same string is passed in
   process and has no such limit.
2. **Text, not a file.** The receiving app gets pasted text, not a `.csv`
   attachment. Gmail puts it in the body, Drive saves a text note. It is
   usable, but it is not a file a spreadsheet opens directly.
3. **"Shared" is always reported.** Android's `Share.share` resolves with
   `sharedAction` whether or not the person actually shared, so `exported`
   flips to "Export again" on a dismiss. Cosmetic.

Also in the same file: `fontFamily: 'Courier'` (line ~371) does not exist on
Android. React Native falls back to the default sans font, not monospace.
Use `Platform.select({ ios: 'Courier', android: 'monospace' })`, as
`DiagnosticsScreen` does.

## Proposed fix (for approval)

Write the CSV to the cache directory (`expo-file-system`) and share the file
(`expo-sharing`), on both platforms. That's a new native module, so it needs
a rebuild. Measure first: the largest real household's export size, read-only
through the MCP.
