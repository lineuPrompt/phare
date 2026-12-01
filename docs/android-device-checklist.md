# Android device checklist

**Written** 2026-11-25. Launch plan Phase 4, item 4.2.

Run it on a real Android phone if you can; the emulator is second best. The
iPhone checklist is in [mobile-v1-phase2.md](mobile-v1-phase2.md). This list
covers the same ground, plus what is different on Android.

**Which build:**
- **Preview APK** (release build, the real app): sections B to K.
- **Development APK** (dev client + Metro): section A only, because
  `/diagnostics` exists only in development builds.
- How to get and install both: [android-play-runbook.md §1](android-play-runbook.md#1-internal-test-build).

**Whose data:**
- Sign in as **Zezinho Test** (credentials: `apps/mobile/.env.test.local`) for
  every write.
- Deletion uses a throwaway account only (T1). Never Zezinho Test, never a
  real household.

Record, for each line: pass / fail, phone model, Android version, and a
screenshot when it fails.

---

## A. Runtime (development APK + Metro)

1. Start Metro: `pnpm --filter @phare/mobile start`. Open the dev APK and
   connect to it.
2. Open `/diagnostics`: type `phare://diagnostics` in the phone's browser,
   or press `?` in Metro's terminal and use the dev menu.
3. **Timezone probe (`assertTimeZoneSupport`):** "passed". A failure means
   Hermes on this phone lacks full ICU. Stop and report: the whole app is
   gated on it.
4. **`businessToday(America/Toronto)`:** matches the real date in Toronto.
   Best checked between 19:00 and 24:00 Toronto time, when UTC is already
   tomorrow: it must still show Toronto's today.
5. **fr-CA codepoints line:** the figure formats as `1 234,56 $`. The
   codepoints must show **U+00A0** both as the thousands separator and before
   `$`, not U+0020 and not U+202F. (Pinned in
   `packages/core/src/__tests__/money.test.ts`.)
6. Review-stream probe (optional): it sends the session since the
   2026-11-02 fix and spends **one** monthly review generation per press.
   Signed in as Zezinho Test, press it once: it should report OK with a
   character count.

## B. Install and first launch (preview APK)

1. The app installs over no older Phare (uninstall the dev build first if
   both use `money.phare.app`).
2. Icon: the lighthouse on navy, not cropped by the launcher's mask (round,
   squircle). Long-press the icon: label is "Phare".
3. Splash: navy with the lighthouse, no white flash.
4. Opens past the splash. If the timezone gate failed, a blocking screen
   would show here. Opening normally means the probe passed on this build.
5. Phone in **French** (Settings → System → Languages): the app is in French.
   Switch back to English: the app follows.

## C. Sign-up and sign-in

1. **Sign up** with a new throwaway address (T1): name, email, password,
   consent. The code email arrives, and entering the code works.
2. Onboarding to the end, with a pay date, two bills and one card.
3. Sign out. **Sign in** as Zezinho Test.
4. Wrong password: a real error message, not a generic one.
5. **Forgot password:** the email arrives. Its link opens **the browser**,
   not the app: Android App Links aren't verified yet (`assetlinks.json` is
   404 until §5 of the runbook). Record what happens. This is expected for
   now, not a failure.
6. Android **Back** button on sign-in, sign-up and reset: goes back one step
   and never exits mid-form with data lost silently.

## D. Keyboard and amounts

1. Quick entry, French phone: type **`12,50`** on the number pad. The entry
   saves as **12.50**, not 1250 and not 12.
2. Same with **`12.50`**: also 12.50.
3. Gboard and, if available, Samsung Keyboard: note whether the pad shows
   `,`, `.` or both. If the pad shows neither, amounts with cents can't be
   typed. **Fail.**
4. The field you're typing in **stays visible above the keyboard** on quick
   entry, onboarding, edit entry, new account, balance and card plan. Android
   relies on window resizing here (no `KeyboardAvoidingView` padding), and
   edge-to-edge can break it. A hidden field is a fail: note which screen.
5. Balance screen: the keyboard is the full keyboard (the iOS
   numbers-and-punctuation pad doesn't exist on Android). A negative balance
   (`-40,25`) can be typed.

## E. Dates

1. Any date field: Android's own calendar dialog opens. Pick a day: the
   field shows **that** day, not the day before or after.
2. Cancel the dialog: the field is unchanged.
3. French phone: the field shows the date in French.

## F. Home

1. Balance today matches the web for Zezinho Test (same minute).
2. "After today's entries" appears only when today's entries move the
   balance.
3. Amounts in French: `1 234,56 $`, no line break between the figure and `$`.

## G. Timeline

1. Current month runs on to the next pay. The low point is marked.
2. Previous month and next month: navigation works, figures load.
3. Scrolling is smooth on a mid-range phone. Note any stutter.

## H. Cards

1. Room on each card: matches the web.
2. Card detail: edit an entry, then delete an entry (Zezinho Test). Both show
   on the web after a refresh.
3. A closed cycle can't be edited (409 lock message, in the right language).

## I. Review

1. Monthly review opens. Zezinho Test is comped (Pro), so the full letter
   shows.
2. French phone: the letter is in French.

## J. Phare Pro (no Google billing yet)

Expected until Google Play Billing ships
([design](google-play-billing-design.md)):
1. More → Account → See Phare Pro **as a non-Pro owner** (T1): the screen
   shows the error "Phare Pro isn't available from the App Store right now".
   The wording names Apple on Android. That's known and fixed by the billing
   work. **No price appears, no purchase starts.**
2. Restore Purchases: an error or "nothing to restore". No crash.
3. As Zezinho Test (comped): "Your household has Phare Pro", and no purchase
   is offered.

## K. Export and deletion (T1 only)

1. More → Account → Export: Android's share sheet opens with the CSV.
   Share to Gmail or Drive. The file is readable.
   - Note: Android reports "shared" even when you dismiss the sheet, so the
     button may change to "Export again" either way. That is cosmetic.
   - The CSV goes through the share intent as text; a very large household
     may hit Android's size limit and show "Export failed"
     ([ticket](tickets/android-export-share-limits.md)). T1 is small, so
     this will not show here.
2. The confirmation field (monospace on iOS) renders in a readable font.
3. **Delete my account** as T1: it completes, and T1 can't sign in again.
4. Never on Zezinho Test.

## L. Sign-off

- Phone(s) and Android version(s): ______
- A: pass / fail. B to K: pass / fail per section.
- Failures filed as tickets under `docs/tickets/`.
