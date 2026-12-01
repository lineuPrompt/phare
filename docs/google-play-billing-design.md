# Google Play Billing design

**Status (2026-11-25): DESIGN. Nothing built. Awaiting Lineu's approval**
(billing + schema: CLAUDE.md §6).

**Decision (Lineu, 2026-11-25):** Phare Pro on Android is sold through Google
Play Billing. Same business model as iOS and web: one entitlement across
Stripe, Apple and Google.

The Apple design this mirrors: [iap-design.md](iap-design.md). Every rule
there applies here unless this file says otherwise.

---

## 1. The rules (unchanged from Apple)

- **Entitlement stays derived**, on every read: `comp OR Stripe OR Apple OR
  Google`. No `is_pro` column.
- **Google's state is mirrored, never trusted from the phone.** The server
  asks Google for the purchase's live state, with its own credentials.
- **Household binding:** every purchase carries the household id
  (`obfuscatedAccountId`, Google's counterpart of Apple's
  `appAccountToken`). The server accepts a purchase only for the household it
  was made for (`account_token_mismatch`). One Google subscription belongs to
  one household (`belongs_to_other_household`, unique index).
- **Owner only.** A household that is already Pro, through any of the three,
  is offered nothing.
- **No typed price.** The app shows Play's own formatted price.
- **Acknowledge only after the server accepted.** Google refunds a purchase
  that isn't acknowledged within 3 days, so an unverified purchase is never
  silently kept or silently lost.
- **Notifications re-retrieve.** A notification body only says "look again";
  the server fetches live state, as the Stripe webhook does.

## 2. Play products

Same IDs as Apple, so `PHARE_PRO_PRODUCT_IDS` in `@phare/core` stays the one
list:

| Subscription (product ID) | Base plan | Renewal |
|---|---|---|
| `phare.app.pro.monthly` | `monthly` | auto-renewing, 1 month |
| `phare.app.pro.yearly` | `yearly` | auto-renewing, 1 year |

- Two subscriptions with one base plan each, not one subscription with two
  base plans. That keeps one product ID per plan, as on Apple.
- No offers (no free trial, no intro price) in v1.
- **Grace period:** Play's default (7 days for monthly). **Account hold:**
  on (Play's default). Both are Lineu's choice in the Console. The code
  handles any setting.
- **Price: Lineu sets it in Play Console.** Never in code or copy. Apple is
  CAD 14.99 / 149.00 and Stripe is 15 / 150; Google takes 15% on
  subscriptions.

## 3. Server

### 3.1 Library and auth

- **No Google SDK.** Two REST calls and one JWT verification don't justify
  `googleapis` (a large dependency). An OAuth service-account token is a
  signed JWT (RS256), done with `node:crypto` in `src/lib/google/`.
  Server-only, so it is fine outside core.
- Google Play Developer API v3:
  - `GET purchases/subscriptionsv2/tokens/{token}` (package
    `money.phare.app`): live state.
  - `POST purchases/subscriptions/{productId}/tokens/{token}:acknowledge`.

### 3.2 `POST /api/google/verify` `{ purchaseToken, productId }`

Mirror of `/api/apple/verify`:
1. Auth, then the caller's household (same code).
2. Reject a body larger than 8 KB (413). Never truncate.
3. `subscriptionsv2.get(purchaseToken)`. A 404 or 410 from Google →
   `subscription_not_found`.
4. Check:
   - `lineItems[0].productId` is in `PHARE_PRO_PRODUCT_IDS`, else
     `unknown_product`;
   - `externalAccountIdentifiers.obfuscatedExternalAccountId` equals the
     caller's household id, else `account_token_mismatch` (403);
   - no other household holds this token, else `belongs_to_other_household`
     (409).
5. **Upgrades and resubscribes:** Google issues a new token and sets
   `linkedPurchaseToken` to the old one. If this household held the linked
   token, the new token replaces it.
6. Write the mirrored columns (§4).
7. If `acknowledgementState` is `ACKNOWLEDGEMENT_STATE_PENDING`:
   **acknowledge on the server.** The server is the one that accepted it, so
   a phone that dies after the request doesn't leave the purchase to be
   refunded.
8. Answer `{ outcome, entitlement }` (same shape as Apple), from
   `loadEntitlement`.
- Every refusal names its `code`. Missing env vars → 503
  `google_not_configured`.

### 3.3 `POST /api/google/notifications` (Real-time Developer Notifications)

- **Transport:** Play → Pub/Sub topic → a **push subscription** to this
  route, with **authentication** on: Pub/Sub attaches a Google-signed OIDC
  token.
- **Authenticate:** verify the `Authorization: Bearer` JWT against Google's
  public keys: `iss` is accounts.google.com, `aud` equals
  `GOOGLE_PUBSUB_AUDIENCE`, `email` equals the push service account and
  `email_verified` is true. Anything else → 401. The route is public, so
  without this anyone could make Phare re-fetch state. Re-fetching is
  harmless, but it's noise.
- **Body:** base64 `message.data` → `{ packageName, subscriptionNotification
  | voidedPurchaseNotification | testNotification }`.
  - Wrong `packageName` → 400.
  - `testNotification` → 200, logged.
  - `subscriptionNotification` → `subscriptionsv2.get(purchaseToken)` →
    find the household by token (or by `obfuscatedExternalAccountId` for a
    first-seen token) → write the columns.
  - `voidedPurchaseNotification` (refund or chargeback) → re-fetch the same
    way, then mark `revoked`.
- **Unknown token, no household:** 200 (otherwise Pub/Sub retries for 7
  days), but `console.error` with the token's last 8 characters. That's a
  visible log, not a silent drop. It happens when a purchase is made and the
  phone never reached `/verify`. The next `/verify` or Restore writes it.
- **Errors talking to Google:** 500, so Pub/Sub retries.

## 4. Schema (migration, written after approval; Lineu applies it)

`supabase/migrations/2026MMDD000000_google_subscription_columns.sql`, the same
shape as `20261016010000_apple_subscription_columns.sql`:

| Column | Type | From Google |
|---|---|---|
| `google_purchase_token` | text, **unique** partial index | the current token |
| `google_product_id` | text | `lineItems[0].productId` |
| `google_status` | text, CHECK | `subscriptionState`, in words: `active`, `canceled`, `grace_period`, `on_hold`, `paused`, `expired`, `pending`, `pending_canceled` |
| `google_expires_at` | timestamptz | `lineItems[0].expiryTime` |
| `google_auto_renew` | boolean | `lineItems[0].autoRenewingPlan.autoRenewEnabled` |
| `google_test_purchase` | boolean | `testPurchase` present. Recorded, **not** gated on (license testers and review must get what they paid for), like `apple_environment` |
| `google_updated_at` | timestamptz | when the server last fetched |

- Written only by the server as `service_role`. Clients have no write on
  `households` (20261016000000).
- VERIFY block: the columns, the CHECKs, the unique index, no client write
  grant, and the exact select from `entitlementServer.ts` running against the
  live table.
- **Apply before deploying** the code that selects these columns:
  `loadEntitlement` fails closed, so every household would read as free.

## 5. Entitlement (`src/lib/entitlement.ts`)

`stripe ?? apple ?? google ?? none`, new reasons:

| Google state | Pro? | Reason |
|---|---|---|
| `active`, expires in the future, auto-renew on | yes | `google_active` |
| `active` with auto-renew off, **or** `canceled`, expires in the future | yes | `google_ending` (Google's "canceled" still has access until expiry) |
| `grace_period`, expires in the future | yes | `google_grace` |
| `on_hold`, `paused`, `expired`, `pending`, `pending_canceled`, or any expiry in the past | no | none |

- **To confirm from a real payload** (CLAUDE.md: a declared type describes
  what can be there): whether `expiryTime` during `IN_GRACE_PERIOD` is the
  grace end or the original renewal date. Log one from a license-tester
  purchase with a declined test card before trusting the grace row.
- Unit-tested like `appleEntitlement`, with mutation runs.

## 6. App (`apps/mobile`)

- **`iap.ts`** splits by `Platform.OS`; the `Store` interface stays.
  `expo-iap` 5.8.2's own types (read 2026-11-25):
  - `fetchProducts({ skus, type: 'subs' })`: on Android, each product
    carries `subscriptionOffers` with an `offerToken` and Play's formatted
    price.
  - `requestPurchase({ request: { google: { skus: [sku],
    obfuscatedAccountId: householdId, subscriptionOffers: [{ sku, offerToken
    }] } }, type: 'subs' })`.
  - `purchase.purchaseToken` on Android is the Play token.
- **`subscription.ts`** stays pure. The verify call moves behind the store:
  `store.verify(post, purchase)` posts to `/api/apple/verify` or
  `/api/google/verify`. All existing tests keep passing, plus Android cases.
- **Finish:** after a 200, `finishTransaction` (which acknowledges on
  Android). The server has already acknowledged (§3.2.7). *Before building:
  read `expo-iap`'s Android source to confirm a second acknowledge is a no-op,
  not an error.*
- **Manage subscription:** `deepLinkToSubscriptions` opens Play's
  subscriptions page on Android (with `skuAndroid`).
- **`proOffer`:** `throughApple: boolean` → `store: 'apple' | 'google' |
  null`. "Manage subscription" only when the store matches the phone. An
  Apple subscriber on Android sees "Your household has Phare Pro", nothing
  to manage.
- **Strings, EN and FR.** Each Apple sentence gets a Google counterpart,
  chosen by platform:
  - `pro.renewal`: "Payment is charged to your Google Play account… manage
    or cancel it at any time in the Play Store, under Payments and
    subscriptions."
  - `pro.nothingToRestore`, `pro.errors.notFound`, `notVerified`,
    `products`, `store`: Google Play wording.
  - Tested: an Android render never uses an Apple key, and iOS never a
    Google one.
- **Deletion warning** (`needsCancelWarning`, `deletion.appleSubscription`):
  extends to `google_active` and `google_grace`, with a Google sentence.
  **Deletion: separate approval** (item 3 below).
- **Compliance:** the rules don't change (no typed price, no Stripe, no
  pricing wording, no web billing link). `sourceCompliance`, `i18nParity`
  and `bundle:check` already scan the Android bundle. Naming "Google Play"
  is allowed, as naming Apple is; the scans need no new rule.

## 7. Web

- Household page, Subscription section, for `google_*` reasons: "Subscribed
  through Google Play", the renewal or end date, "Manage it in the Play Store
  → Payments and subscriptions". Built together with Apple's piece 4 (still
  pending), as one change.
- Stripe checkout already refuses a household that is Pro, for any reason.
- `/api/me`: add the Google expiry and renewal state for that display.

## 8. What Lineu sets up

After the Play account and the first internal-testing upload
([runbook §2](android-play-runbook.md#2-google-play-account-and-the-app-l)):

1. **Payments profile:** Play Console → Setup → Payments profile (bank, tax
   info). Required before any product can be created.
2. **Products:** Monetize with Play → Products → Subscriptions → create the
   two in §2. Prices in CAD, Canada only. Names and benefits:
   play-store-listing.md §8.
3. **Server service account `play-billing`:** same Cloud project as
   `play-submit`. Key → base64 → Vercel `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_B64`.
   The key downloads to your PC: delete that file once Vercel has it.
   Play Console permissions for Phare: **View financial data, orders and
   cancellation survey responses** and **Manage orders and subscriptions**.
   Nothing else.
4. **RTDN:**
   - Cloud → Pub/Sub → create topic `play-rtdn`. On the topic → Permissions →
     add principal `google-play-developer-notifications@system.gserviceaccount.com`
     with role **Pub/Sub Publisher**.
   - Create a **push** subscription: endpoint
     `https://phare.money/api/google/notifications`, enable authentication,
     service account `play-rtdn-push@…`, audience = that URL. Vercel:
     `GOOGLE_PUBSUB_AUDIENCE`, `GOOGLE_PUBSUB_PUSH_SA`.
   - Play Console → Monetize with Play → Monetization setup → Real-time
     developer notifications → topic
     `projects/phare-play/topics/play-rtdn` → **Send test notification**.
     The server logs it.
5. **License testers:** Play Console → Settings → License testing → add the
   test Google accounts. Their purchases are free, renew in minutes, and can
   simulate a declined card.
6. **Taxes (for the accountant):** Google collects and remits GST/HST/QST on
   Play sales to Canadian buyers. Confirm for a sole proprietorship
   registered in Quebec.

## 9. Order and estimate

| # | Piece | Needs | Estimate |
|---|---|---|---|
| 1 | Migration (written → Lineu applies → verified live) | approval | 0.5 day |
| 2 | Server: Google auth, `subscriptionsv2` client, map, `/verify`, entitlement, tests + mutation | 1 | 1.5 days |
| 3 | Server: RTDN route + OIDC verification, tests | 2 | 1 day |
| 4 | App: Android store, platform strings EN/FR, tests. **Rebuild needed** | 2 | 1 day |
| 5 | Web display (with Apple piece 4) | 2 | 0.5 day |
| 6 | Live verification: license-tester purchase on Zezinho Test from an internal-testing install, restore, cancel, grace, refund | Play account, products, §8 done | 0.5 to 1 day |

**Total: about 5 days of build**, plus Lineu's §8 setup. Pieces 1 to 5 can be
built before the Play account exists. Piece 6 can't: a purchase only works
from an app installed through a Play testing track.

## 10. Decisions for Lineu

1. **Approve this design** (schema §4, entitlement §5, server acknowledge
   §3.2.7, notifications §3.3).
2. **Products:** two subscriptions with one base plan each, the same IDs as
   Apple. *Recommended: yes.*
3. **Deletion warning** extends to a renewing Google subscription (warn,
   explain how to cancel, still allow deletion). *Recommended: yes.*
   Deletion: separate approval.
4. **Grace period and account hold:** Play's defaults. *Recommended: yes.*
5. **Price:** yours to set in Play Console.
