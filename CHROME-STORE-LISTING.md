# Chrome Web Store listing — Comic Translate 4 Free

## Short description (132 chars max)

Translate manga and comics in your browser. Reads Japanese, English, Simplified/Traditional Chinese; translates into 114 languages.

(Count: 131)

## Detailed description

Read manga in your language — right in the browser.

Comic Translate 4 Free translates manga and comic pages automatically as you browse. It reads Japanese, English, Simplified and Traditional Chinese (with auto-detect), and translates into 114 languages. Open a page, and the translated version replaces the original image in place — speech bubbles filled with your language.

✨ Features

⏺ Automatic translation (Pro) — open a manga page on an allowed site and the translated version appears in place, no button click needed. Free for 40 images a day; unlimited with Pro.
⏺ Manual translation is always free — click Translate, right-click an image, or long-press it on a phone. Manual translation never counts toward the daily limit, with or without Pro.
⏺ Every picture on the page — auto-translate handles all pictures on a page (up to 50 per run), not just the main image.
⏺ Pre-translate the next page (Pro) — while you read the current page, the next page's picture is translated in the background, so it is ready the moment you open it (one picture only; on by default, turn it off in Settings). Free for 40 images a day; unlimited with Pro.
⏺ Engine failover — if the selected translation engine fails, or returns text in the wrong language, the extension automatically falls back to Google Translate, keeping the bubbles that already translated correctly. Free, always on.
⏺ Right-click any image — choose "Send to Comic Translate 4 Free" to translate a specific picture, even one smaller than the minimum size. On a phone, long-press the image and tap the pill that appears.
⏺ 114 target languages via Google Translate, Gemini, or your own local LM Studio server.
⏺ Source language auto-detect — Japanese, English, Simplified/Traditional Chinese identified automatically from the OCR'd text.
⏺ Long-strip / webtoon support — tall pages are processed in overlapping segments so text stays sharp.
⏺ 22 UI languages — the extension interface follows your browser's language setting.
⏺ Master switch — one switch in the popup turns the extension fully off or on.
⏺ One tab at a time — while one tab is translating, the other tab's Translate is grayed out. Cancel reads "Cancel other tab".

🔒 Privacy

⏺ The AI runs on your machine. Bubble detection, OCR, and inpainting all run locally in your browser. Detection and OCR run via WebAssembly. Inpainting runs on GPU on Chrome (with WebAssembly fallback), and via WebAssembly on Firefox. Your pages never leave your device.
⏺ Only translated text is sent out — just the extracted strings go to the translation service you choose (Google Translate / Gemini / your local LM Studio).
⏺ No account, no tracking, no telemetry. All settings and cached models stay in your browser's local storage.

🚀 Installation

Install from the Chrome Web Store — one click, automatic updates.

After installing, the models download automatically in the background (~350 MB: detector, OCR, inpainter). They're cached in the browser and verified by SHA-256 checksum. If a translation starts before they finish, it waits for them.

💡 How to Use

1. Allow the site first — click the extension icon and press Allow this site (or enable ALLOW ALL SITES). Translation only runs where you've granted permission.

2. Reload the manga page — it starts translating automatically when the page loads. A pill in the top-right shows live progress (Capturing → Detecting → OCR → …).
3. Done — the page's pictures are replaced in place with the translated versions.

Tips:
⏺ Right-click any image → Send to Comic Translate 4 Free to translate just that picture.

⏺ If a site blocks downloads (HTTP 403), the extension automatically retries via a background tab.
⏺ Pick your translation engine in Settings: Google Translate (no key), Gemini (key required, recommended — better manga translation), or LM Studio (local server).

🔑 Get a Gemini API key

Gemini gives the best manga translations. To use it as the translation engine:

1. Open Google AI Studio (https://aistudio.google.com/apikey) and click "Create API key"
2. Pick or create a Google Cloud project if asked
3. Copy the key
4. Paste it into the Gemini API key field in the extension's Settings, then click "Check Gemini connection"
5. Pick Gemini as the translation engine in Settings

💎 Pro

Auto-translate and pre-translate are Pro features — free for 40 images a day, unlimited with a Pro subscription. Only finished auto-translated and pre-translated images count, one per image whatever its height. Manual translation is always free and unlimited, and never counts.

⏺ Buy a license key, paste it into the License key field in the extension's Settings, and click Activate Pro. The key works on up to 5 browsers.
⏺ When you hit the 40-image free limit, a popup reminds you once a day. After you rate the extension, Get Pro offers you a discount code — tap it to copy the code and open checkout.

⚠️ Known Issues

⏺ No Korean OCR yet — source languages are Japanese, English, and Simplified/Traditional Chinese. (Korean remains available as a translation target.)
⏺ Large sessions — translating dozens of images in one session can restart the extension in the background. If that happens, the run resumes automatically from where it left off.
⏺ Firefox — models run in the background page (no offscreen documents), sharing memory with everything else. Restart the browser if you see "no available backend found".
⏺ Firefox is slower than Chrome — Firefox extensions cannot use shared memory for multi-threading (SharedArrayBuffer), so the model runs on one CPU thread. This is a Firefox platform limit, not an extension bug (Mozilla bug 1673477 (https://bugzilla.mozilla.org/show_bug.cgi?id=1673477)).
⏺ Google Translate uses the unofficial free endpoint and may be rate-limited.

PolyForm Noncommercial License 1.0.0 — see LICENSE.

