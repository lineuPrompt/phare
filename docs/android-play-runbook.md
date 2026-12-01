# Android and Google Play: runbook

**Written** 2026-11-25. Launch plan Phase 4. Lineu's steps are marked **(L)**.

Decided by Lineu, 2026-11-25:
- Phare Pro on Android is sold through **Google Play Billing**: one
  entitlement across Stripe, Apple and Google
  ([design](google-play-billing-design.md), awaiting approval).
- Account: Google Play **organization** account for PHARE (sole
  proprietorship, NEQ 2282760505). D-U-N-S requested; the Play account is
  not created yet.

---

## 1. Internal test build

### Profiles (`apps/mobile/eas.json`)

| Profile | What it makes | Use |
|---|---|---|
| `development` | **APK**, dev client. Loads JS from Metro on your PC | `/diagnostics`, debugging |
| `preview` | **APK**, release build, production API | The real app, sideloaded for testing. `buildType: "apk"` added 2026-11-25 (EAS otherwise makes an AAB, which a phone can't install) |
| `production` | **AAB**, release, `autoIncrement` versionCode | Upload to Play. Only after the Play account exists |

- Signing: EAS's remote keystore ("Build Credentials 4NAmFzYdpa", the same
  one the November dev builds used).
- Version: `appVersionSource: remote`, so EAS keeps the versionCode, not
  `app.json`. Only `production` increments it.
- Local Android builds fail on Windows path length. Always use EAS cloud
  builds.

### Commands (from `apps/mobile`)

```
eas build --profile preview --platform android
eas build --profile development --platform android
```

A build takes about 15 to 30 minutes, including the free-tier queue.

### Install on a phone **(L)**

1. Open the build's page on expo.dev on the phone (or scan the QR code on
   that page with the phone's camera). Tap **Install** to download the `.apk`.
2. Open it. Android asks to allow installs from this source (Chrome or
   Files): **Settings → allow from this source**, then go back and install.
3. Play Protect may warn "unrecognized developer". Tap **More details →
   Install anyway**. It's the sideload, not a problem with the app.
4. The preview and development APKs use the same package name
   (`money.phare.app`) and the same key, so one replaces the other.
   Uninstall first if Android refuses ("package conflicts").

### Install on the emulator **(L)**

1. Start the emulator from Android Studio (Device Manager → ▶).
2. Download the `.apk` from the build page on the PC.
3. Drag it onto the emulator window, or run
   `adb install -r <path-to>.apk`.
4. To sign in with Google Play later (billing tests), the emulator image must
   be a **"Google Play"** image, not "Google APIs".

### Then

Run [android-device-checklist.md](android-device-checklist.md).

---

## 2. Google Play account and the app **(L)**

Once the D-U-N-S number arrives:

1. https://play.google.com/console/signup → **Organization** → enter the
   D-U-N-S, legal name exactly as D&B has it, address, a public developer
   email and phone, and pay the US$25 fee. Google verifies the organization
   (days).
2. Organization accounts are **not** subject to the "12 testers for 14 days"
   closed-testing rule. That rule applies to personal accounts created after
   November 13, 2023. Confirm on the account's dashboard: if Google lists a
   closed-test requirement, it applies anyway.
3. **Create app:** name "Phare", default language **English (Canada) –
   en-CA**, App, Free (free to download, with in-app purchases), accept
   declarations.
4. **App content** (left menu, "Policy and programs → App content"): fill it
   in from [play-store-listing.md](play-store-listing.md) §3 to §8.
5. **Store presence → Main store listing:** from play-store-listing.md §1
   and §2. Add French (Canada) – fr-CA as a translation.
6. **Countries:** Canada only (Production → Countries/regions).

### The first upload is manual

Google's API can't create an app's first release, so the first `.aab` is
uploaded by hand:

1. `eas build --profile production --platform android` → download the `.aab`.
2. Play Console → Test and release → Testing → **Internal testing** → Create
   new release → accept **Play App Signing** → upload the `.aab` → Save →
   Review → Start rollout.
3. Testers tab → create an email list (yourself + test accounts) → copy the
   opt-in link and open it on the phone.

Every later upload: `eas submit` (§4).

---

## 3. Service account for `eas submit` **(L)**

Two service accounts, kept apart on purpose:
- **`play-submit`**: uploads builds. Its key stays on your PC.
- **`play-billing`**: the server's, for verifying purchases. It is created
  when the billing work is approved
  ([design §8](google-play-billing-design.md#8-what-lineu-sets-up)), and its
  key goes into Vercel.

Neither key can do the other's job.

### Google Cloud

1. https://console.cloud.google.com → project selector (top bar) → **New
   project** → name `phare-play` → Create. Select it.
2. **APIs & Services → Library** → search "Google Play Android Developer
   API" → **Enable**.
3. **IAM & Admin → Service Accounts → + Create service account:**
   - Name: `play-submit`. ID: `play-submit`.
   - **Create and continue.** Skip "Grant this service account access to
     project" (no Cloud role needed) → **Continue → Done**.
4. Click `play-submit@phare-play.iam.gserviceaccount.com` → **Keys** tab →
   **Add key → Create new key → JSON → Create.** The file downloads once.
5. Move it to **`C:/Users/lineu/eas-keys/play-submit.json`**, next to the
   Apple `.p8`. Never put it in the repo (`.gitignore` doesn't cover `.json`).

### Play Console

6. https://play.google.com/console → **Users and permissions** (left menu,
   account level) → **Invite new users**.
7. Email: `play-submit@phare-play.iam.gserviceaccount.com`.
8. **App permissions** tab → **Add app** → Phare → **Apply**, then tick:
   - Release to production, exclude devices, and use Play App Signing
   - Release apps to testing tracks
   - Manage testing tracks and edit tester lists

   Leave **Account permissions** unticked.
9. **Invite user** → Send invitation. Service accounts don't need to accept.
   It is active within minutes (sometimes up to 24 h, before the first
   submit works).

---

## 4. `eas.json` submit configuration

Already added (2026-11-25):

```json
"submit": {
  "production": {
    "android": {
      "serviceAccountKeyPath": "C:/Users/lineu/eas-keys/play-submit.json",
      "track": "internal",
      "releaseStatus": "draft"
    }
  }
}
```

- `track: internal`: uploads go to internal testing, never straight to
  production. You promote a release in the Console when it's ready.
- `releaseStatus: draft`: required while the app has never been published
  (Play refuses "completed" releases on a draft app). Once the app is live,
  change it to `completed` to make releases available to testers without a
  click.
- Command (from `apps/mobile`):
  `eas submit --profile production --platform android --latest`.
- **Ask before any production rollout**, as with the App Store.

---

## 5. Android App Links (`/auth/callback`)

`app.json` already declares the intent filter
(`https://phare.money/auth/callback`, `autoVerify`). Android verifies it
against `https://phare.money/.well-known/assetlinks.json`, which returns
**404 today** (fails closed: env vars not set).

**(L)** In Vercel (Production), set:
- `ANDROID_PACKAGE_NAME` = `money.phare.app`
- `ANDROID_SHA256_FINGERPRINTS` = comma-separated SHA-256 fingerprints:
  1. EAS's keystore (for the preview and dev APKs): `eas credentials -p
     android` → production/preview → Keystore → copy "SHA256 Fingerprint".
  2. Google's **app signing key** (for installs from Play): Play Console →
     Test and release → Setup → **App signing** → "App signing key
     certificate" → SHA-256. **Not** the upload key. The upload key is EAS's
     key from item 1.

Then redeploy, and check: `curl https://phare.money/.well-known/assetlinks.json`
shows both fingerprints. On the phone, reinstall the app, then
`adb shell pm get-app-links money.phare.app` should say `verified`.

Until then, email links (password reset, confirmation) open in the browser
on Android.
