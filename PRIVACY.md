# Privacy Policy — Comic Translate 4 Free

Last updated: December 23, 2026

Comic Translate 4 Free is a browser extension that translates text inside comic
and manga page images. This policy explains what data the extension handles and
where that data goes.

## The short version

- The extension has no analytics, no tracking, and no accounts, and the
  developer runs no servers that receive your translation activity. The one
  exception is voluntary: if you submit the feedback or uninstall form, what
  you type there is sent to the developer through Web3Forms (see below).
- All machine learning — text detection, OCR, and inpainting — runs **locally
  in your browser**. Comic images never leave your device for processing.
- The only translation data that leaves your browser is the **recognized
  text** sent to a translation service so it can be translated: the service
  you choose in settings, or — if that service fails — the failover service
  described below.

## Data processed and stored locally

- **Comic page images.** The extension reads the comic/manga image on the page
  you are viewing and processes it entirely on your device (detecting text
  regions, recognizing characters, erasing original text, rendering
  translations).
- **Your settings.** Source and target languages, translation backend and API
  keys, the allowed-sites list, model download state, and UI preferences are
  stored locally in your browser (`chrome.storage`). An API key is sent only
  to its own service's endpoint to authenticate your requests — your Gemini
  key only to Google's Gemini API, your LM Studio key (if you set one) only
  to the LM Studio server URL you configured. Keys are never sent to any
  other service, including a failover service.
- **Pro usage count.** How many finished auto-translated and pre-translated
  images you translated today (for the free 40-images-a-day limit) is stored
  locally in your browser. Manual translation never counts. The count is
  never sent anywhere.
- **Pro license key.** If you buy Pro, your license key is stored locally in
  your browser. It is sent only to Dodo Payments, to check that it is valid
  (see below).
- **Downloaded ML models.** The text detector, OCR, and inpainting models
  (~340 MB total) are downloaded once from Hugging Face and cached in your
  browser (IndexedDB) so translation works offline afterwards.
- **Translated page cache.** Pages you translate are cached for the current
  browser session only, so revisits load instantly. The cache is wiped when the
  browser closes.

## Data transmitted to third parties

To translate text, the extension must send the **recognized text** (and nothing
else — no images, no page URLs, no personal information) to the translation
service you selected in settings:

| Service | What is sent | Notes |
|---|---|---|
| Google Translate (default, free, no key) | Recognized text, source and target language codes | Subject to Google's privacy policy |
| Gemini (key required, recommended) | Same as above, plus your API key authenticates the request | Subject to Google's privacy policy; key is stored locally and sent only to Google's Gemini API endpoint |
| LM Studio | Same as above, plus your LM Studio key if you set one | Sent to the server URL you configured — commonly your own local machine, in which case data never leaves your device; the key is sent only to that server |

### Engine failover

Failover is always on. If your selected engine fails, the recognized text
that still needs translating is sent to a different service than the one you
selected:

- If **Gemini** or **LM Studio** is selected and fails, the text is retried
  with **Google Translate**.
- If **Google Translate** is selected and fails, the text is retried with
  **Gemini** if you have configured a Gemini API key, or otherwise with
  **LM Studio** if you have configured it. If neither is configured, no
  failover service receives the text.

The same recognized text and language codes are sent as in the table above.
Your API keys are never sent to a failover service that is not their own:
for example, your Gemini key is not sent to Google Translate or LM Studio,
and your LM Studio key is not sent to Google Translate or Gemini.

## Pro subscriptions (Dodo Payments)

Pro is an optional paid subscription that unlocks
unlimited auto-translate and pre-translate. The current price is shown at
checkout before you pay. Payments are
processed by Dodo Payments, the merchant of record. The extension never sees
or stores your payment details — card numbers, billing addresses, and
payment history live with Dodo, under Dodo's privacy policy.

To check your Pro access, the extension sends your license key (and a
random per-browser installation id) to Dodo's license servers when you
activate Pro, and re-checks once a day while Pro is active. Nothing else
is sent to Dodo.

## Feedback and uninstall forms (Web3Forms)

The feedback page and the uninstall page on this site have optional forms.
Nothing is sent unless you fill in a form and press Send. When you do, the
form contents are submitted through Web3Forms (a form-delivery service),
which forwards them to the developer by email:

- **Feedback form:** the type you pick, your feedback text, and — only if
  you enter them — a page URL and your email address.
- **Uninstall form:** your email address and your feedback text.

Web3Forms processes the submission to deliver it, under its own privacy
policy. Do not put anything in a form that you do not want the developer to
read. If you never submit either form, Web3Forms receives nothing.

Image downloads are ordinary web requests: when the extension reads the page's
image from its host (or its CDN) or downloads models from Hugging Face, those
servers see the same request metadata any browser fetch would reveal. No
extension-specific identifiers are attached.

## Permissions and why they are needed

The extension requests browser permissions only to perform its single purpose —
translating comic images in place. Details are listed in the Chrome Web Store
and Firefox Add-ons listings. In particular, website content is accessed solely
to find and translate the comic image on pages you allow; the site-access gate
means translation never runs on sites you have not approved.

## Data retention

Apart from feedback you voluntarily submit (above) and the Pro license
checks handled by Dodo Payments, the developer collects and retains nothing.
Locally stored data
(settings, cached models, session page cache) lives only in your browser: you
can clear the page cache from the options page, remove downloaded models from
the options page, and erase everything by removing the extension.

## Children

The extension is a general-purpose translation tool and is not directed at
children. Since the extension collects no data about its users, there is
nothing to delete on request —
but a parent or guardian can remove the extension and its local data at any
time via the browser.

## Changes to this policy

If the extension's data practices change, this policy will be updated and the
change noted in the release notes. Continued use of the extension after a
change constitutes acceptance of the updated policy.

## Contact

Comic Translate 4 Free is licensed under the PolyForm Noncommercial License 1.0.0. For questions about this policy,
open an issue at https://github.com/jameslee0623/Comic-Translate-4-Free.
