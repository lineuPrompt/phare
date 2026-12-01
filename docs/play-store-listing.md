# Google Play listing: draft for Lineu's approval

**Written** 2026-11-25. Launch plan Phase 4, item 4.4. Paste targets are Play
Console's own field names. Lengths are counted by script (see the end of this
file). Prices are never typed here: Play shows its own.

Setup steps (account, first upload, service account): [android-play-runbook.md](android-play-runbook.md).

---

## 1. Main store listing: English (Canada), en-CA

**App name** (30 max):
> Phare

**Short description** (80 max):
> Plan your household's money, day by day, from today to your next payday.

**Full description** (4,000 max):
> Phare is a planning system for Canadian households. It answers one question every day: will the money in our chequing account cover what's coming before the next pay arrives?
>
> YOUR TIMELINE
> Phare lays out your chequing account day by day: each paycheque, each bill, each card payment on the date it actually happens. You see the low point before you reach it, not after.
>
> REAL MONTHS, NEVER AVERAGES
> A bi-weekly paycheque lands twice in most months and three times in some. Phare shows the month you'll actually live, not a smoothed-out average that's wrong in both directions.
>
> ROOM ON YOUR CARDS
> For each credit card, see this month's spending, the goal you set, and how much room is left.
>
> QUICK ENTRY
> Add an expense in a few taps, on the right card or account. French keypads welcome: 12,50 reads as 12,50.
>
> BUILT FROM WHAT YOU ALREADY KNOW
> Start with your pay, your bills and how often each one comes. Phare does the math: monthly figures, pay schedules, card cycles.
>
> A MONTHLY REVIEW IN PLAIN WORDS
> At the end of each month, Phare writes a short review of how it went, using the figures from your own plan.
>
> PHARE PRO
> Phare is free to use. Phare Pro, an optional subscription through Google Play, plans further ahead, opens the full monthly review, lets you regenerate your plan and create your own spending categories.
>
> MADE FOR CANADA, IN ENGLISH AND FRENCH
> Canadian dollars, Canadian pay schedules, and an app that speaks your language.
>
> YOUR DATA STAYS YOURS
> Export your transactions and delete your account from inside the app at any time. Create your account in the app, or sign in with the one you already use at phare.money.
>
> Terms of Use: https://phare.money/en/terms
> Privacy Policy: https://phare.money/en/privacy

## 2. Translation: French (Canada), fr-CA

**Nom de l'application** (30 max):
> Phare

**Brève description** (80 max):
> Planifiez l'argent du ménage, jour après jour, jusqu'à la prochaine paie.

**Description complète** (4 000 max):
> Phare est un système de planification pour les ménages canadiens. Il répond chaque jour à une question : l'argent dans notre compte chèques suffira-t-il à couvrir ce qui s'en vient avant la prochaine paie?
>
> VOTRE CHRONOLOGIE
> Phare déploie votre compte chèques jour par jour : chaque paie, chaque facture, chaque paiement de carte à la date où il a vraiment lieu. Vous voyez le creux avant d'y arriver, pas après.
>
> DE VRAIS MOIS, JAMAIS DES MOYENNES
> Une paie aux deux semaines tombe deux fois la plupart des mois, et trois fois dans certains. Phare montre le mois que vous allez réellement vivre, pas une moyenne lissée qui se trompe dans les deux sens.
>
> LA MARGE SUR VOS CARTES
> Pour chaque carte de crédit, voyez les dépenses du mois, l'objectif que vous vous êtes fixé et la marge qu'il vous reste.
>
> SAISIE RAPIDE
> Ajoutez une dépense en quelques touches, sur la bonne carte ou le bon compte. Le clavier français est le bienvenu : 12,50 se lit bien 12,50.
>
> BÂTI À PARTIR DE CE QUE VOUS SAVEZ DÉJÀ
> Commencez par vos paies, vos factures et leur fréquence. Phare s'occupe des calculs : montants mensuels, calendriers de paie, cycles de cartes.
>
> UNE REVUE MENSUELLE EN MOTS SIMPLES
> À la fin de chaque mois, Phare rédige un court bilan du mois écoulé, à partir des chiffres de votre propre plan.
>
> PHARE PRO
> Phare est gratuit. Phare Pro, un abonnement facultatif offert par Google Play, planifie plus loin, ouvre la revue mensuelle complète, permet de régénérer votre plan et de créer vos propres catégories de dépenses.
>
> CONÇU POUR LE CANADA, EN FRANÇAIS ET EN ANGLAIS
> Des dollars canadiens, des calendriers de paie canadiens, et une application qui parle votre langue.
>
> VOS DONNÉES RESTENT LES VÔTRES
> Exportez vos transactions et supprimez votre compte à partir de l'application, en tout temps. Créez votre compte dans l'application, ou connectez-vous avec celui que vous utilisez déjà sur phare.money.
>
> Conditions d'utilisation : https://phare.money/fr/terms
> Politique de confidentialité : https://phare.money/fr/privacy

**Before pasting:** the "Phare Pro" paragraph assumes Google Play Billing
ships in this version. If the first Android release goes out before billing,
drop that paragraph in both languages.

---

## 3. Store settings

| Field | Value |
|---|---|
| App category | **Finance** |
| Tags | Personal finance; Productivity. Pick from Play's list: no "budget" tags |
| Contact email | support@phare.money |
| Website | https://phare.money |
| Phone | Optional. Leave empty unless the organization verification asks for one |
| Privacy policy URL (App content) | https://phare.money/en/privacy |
| Countries | Canada only |
| Price | Free (with in-app purchases) |

---

## 4. Data safety

Play's definitions differ from Apple's:
- **"Shared"** means transferred to a third party. A **service provider**
  that processes data on Phare's behalf (Supabase hosting, Anthropic for the
  review, Brevo for email) is **not** sharing.
- Only data the **Android app** collects or sends counts. Stripe isn't in the
  app: a Play purchase goes to Google, and Phare keeps only its status.

**Overview answers:**

| Question | Answer |
|---|---|
| Does your app collect or share any of the required user data types? | **Yes** |
| Is all of the user data collected by your app encrypted in transit? | **Yes** (HTTPS only: Supabase and phare.money) |
| Which ways do you provide for users to request their data be deleted? | **In-app** (More → Account → Delete my account), **and** a web link: `https://phare.money/en/faq#delete-my-account` |
| Data deletion: also let people delete some data without deleting the account? | **Yes**: entries, recurring items, accounts and cards can each be deleted in the app |
| Has your app been independently validated against a global security standard? | **No** |

**Data types collected.** Shared: **none**. Each row is "Collected: yes,
Shared: no".

| Category → type | Required or optional | Processed ephemerally? | Purposes |
|---|---|---|---|
| Personal info → **Name** | Required (sign-up) | No | App functionality; Account management |
| Personal info → **Email address** | Required | No | App functionality; Account management; Developer communications (account emails: code, password reset) |
| Personal info → **User IDs** | Required | No | App functionality; Account management |
| Financial info → **Purchase history** | Optional (only if the household subscribes) | No | App functionality (unlocks Phare Pro) |
| Financial info → **Other financial info** (income, bills, balances, card names, entry descriptions) | Required | No | App functionality |
| App activity → **App interactions** (onboarding steps, screens opened, the daily "returned" record) | Required | No | Analytics |

**Not collected:** location, web browsing, contacts, messages, photos,
videos, audio, files, calendar, health and fitness, device or other IDs,
crash logs, diagnostics (no crash or analytics SDK), "user payment info" (card
numbers stay with Google), credit score, other personal info such as address
or phone.

**Notes behind the answers** (not pasted):
- "Purchase history" becomes true with Google Play Billing (Phare stores the
  subscription's token, plan, status and renewal dates). Until billing ships,
  answer **No** for it.
- The monthly review sends the household's figures to Anthropic to put them
  into words: a service provider on Phare's behalf, not sharing. The Privacy
  Policy must name it (it does on the web: confirm the wording with counsel).
- Brevo sends the account emails: a service provider, not sharing.
- "Developer communications" covers the account emails only. Phare sends no
  marketing email today. If that changes, update this form.
- Household members see each other's entries inside the same household. That
  is the feature, not sharing with a third party.

---

## 5. Content rating (IARC questionnaire)

- Email: support@phare.money. Category: **"All other app types"**
  (not a game, not social, not a communication app).

| Question | Answer |
|---|---|
| Violence, fear, sexuality, nudity, crude humour, language | **No** to every one |
| Controlled substances (drugs, alcohol, tobacco) | **No** |
| Gambling, simulated gambling | **No** |
| Does the app allow users to interact or exchange content with other users? | **No**. Members of one household see a shared plan; there's no messaging, no public profile, no content shared outside the household. *Lineu to confirm this reading.* |
| Does the app share the user's current physical location? | **No** |
| Does the app allow users to purchase digital goods? | **Yes** (Phare Pro, through Google Play) |
| Is the app a web browser or search engine? | **No** |
| Is the app primarily a news or educational product? | **No** |

Expected result: **Everyone / PEGI 3 / ESRB Everyone**.

---

## 6. Financial features declaration

Play Console → App content → **Financial features**.

- **Does your app provide any financial features?** Yes.
- Select only the **personal finance / money management** option: the one
  for apps that help people track and plan their own money. Play's label
  varies; it isn't banking, lending, payments or investing.
- **No** to everything else: personal loans, earned wage access, credit
  cards or lines of credit, banking or deposits, payments or money transfer,
  crypto, stocks or trading, insurance, debt relief, tax.
- If Play asks for a licence for the selected feature: none is needed. Phare
  holds no money, moves no money, gives no credit and no investment advice.
  It shows a household's own figures. *If Play insists on a licence or a
  regulated category, stop and ask counsel before answering.*

---

## 7. Other App content answers

| Section | Answer |
|---|---|
| **Ads** | No, the app contains no ads |
| **App access** | All or some functionality is restricted → add the demo household credentials (the same Pro demo as App Store review: `<DEMO_EMAIL>` / `<DEMO_PASSWORD>`), with instructions: "Sign in on the first screen." Add the non-Pro demo too once billing ships |
| **Target audience** | **18 and over** only. Not designed for children. Doesn't appeal to children |
| **News app** | No |
| **Government app** | No |
| **Health** | No health features |
| **COVID-19** | Not a COVID-19 app |
| **Account deletion** | Web URL: `https://phare.money/en/faq#delete-my-account` (live in both languages, 2026-11-25) |

---

## 8. Phare Pro products (only with Google Play Billing)

Set up in Play Console → Monetize with Play → Products → **Subscriptions**,
per [google-play-billing-design.md §8](google-play-billing-design.md#8-what-lineu-sets-up).

| Product ID | Base plan ID | Name EN | Name FR | Benefits (EN, FR) |
|---|---|---|---|---|
| `phare.app.pro.monthly` | `monthly` | Phare Pro, monthly | Phare Pro, mensuel | Plan further ahead · Read the full monthly review / Planifiez plus loin · Lisez la revue mensuelle complète |
| `phare.app.pro.yearly` | `yearly` | Phare Pro, yearly | Phare Pro, annuel | Same |

---

## 9. Graphics

| Asset | Spec | Status |
|---|---|---|
| App icon | 512 × 512, 32-bit PNG, ≤ 1 MB | **Generated**: [`play-store-assets/icon-512.png`](play-store-assets/icon-512.png), from `apps/mobile/assets/icon.png` |
| Feature graphic | 1024 × 500, PNG/JPEG, no alpha | **Generated**: [`feature-graphic-en.png`](play-store-assets/feature-graphic-en.png), [`feature-graphic-fr.png`](play-store-assets/feature-graphic-fr.png). Lighthouse mark + "Phare" + tagline on the icon's navy |
| Phone screenshots | 2 to 8 per language, 16:9 or 9:16, each side 320 to 3,840 px; at least 1080 px for promotion | **Lineu captures**, on the preview APK, demo household, per language |
| Tablet screenshots | Optional | Skip (phone-only app) |

**Screenshots (L):** same set and order as the App Store (app-store-listing.md),
from the demo household:
1. Timeline: a month with a visible low point before payday
2. Cards: "Room on your cards", one card over goal
3. Quick entry
4. Onboarding: "Enter your numbers"
5. Account: Privacy policy row and account deletion

Capture: phone in English, then French. Power + volume-down, or from the
emulator's camera button (Pixel 7/8 image = 1080 × 2400, accepted). No real
household's data, no notification icons in the status bar if possible.

---

## Length check

Counted 2026-11-25 by script (characters, as Play counts):

| Field | EN | FR | Max |
|---|---|---|---|
| Short description | 72 | 73 | 80 |
| Full description | 1,730 | 2,017 | 4,000 |
