# Comic Translate 4 Free

Language: [English](README.md) · [हिन्दी](README/README.hi.md) · [日本語](README/README.ja.md) · [한국어](README/README.ko.md) · [简体中文](README/README.zh-CN.md) · [繁體中文](README/README.zh-TW.md) · [Español](README/README.es.md) · [العربية](README/README.ar.md) · [Français](README/README.fr.md) · [বাংলা](README/README.bn.md) · [Português](README/README.pt.md) · [Русский](README/README.ru.md) · [Tiếng Việt](README/README.vi.md) · [Bahasa Indonesia](README/README.id.md) · [اردو](README/README.ur.md) · [Deutsch](README/README.de.md) · [Română](README/README.ro.md)

Read manga in your language — right in the browser.

Comic Translate 4 Free translates manga and comic pages automatically as you browse. It reads Japanese, English, Simplified and Traditional Chinese (with auto-detect), and translates into 114 languages. Open a page, and the translated version replaces the original image in place — speech bubbles filled with your language.

### 📸 Before & After

| Before (Japanese) | After (English) |
| --- | --- |
| ![Original Japanese manga page](docs/images/wikipe-tan-original.jpg) | ![Translated to English](docs/images/wikipe-tan-en.jpg) |

<details>
<summary>See translations in 14 more languages</summary>

| Hindi | Korean | Simplified Chinese |
| --- | --- | --- |
| ![Hindi](docs/images/wikipe-tan-hi.jpg) | ![Korean](docs/images/wikipe-tan-ko.jpg) | ![Simplified Chinese](docs/images/wikipe-tan-zh-CN.jpg) |

| Traditional Chinese | Spanish | Arabic |
| --- | --- | --- |
| ![Traditional Chinese](docs/images/wikipe-tan-zh-TW.jpg) | ![Spanish](docs/images/wikipe-tan-es.jpg) | ![Arabic](docs/images/wikipe-tan-ar.jpg) |

| French | Bengali | Portuguese |
| --- | --- | --- |
| ![French](docs/images/wikipe-tan-fr.jpg) | ![Bengali](docs/images/wikipe-tan-bn.jpg) | ![Portuguese](docs/images/wikipe-tan-pt.jpg) |

| Russian | Vietnamese | Indonesian |
| --- | --- | --- |
| ![Russian](docs/images/wikipe-tan-ru.jpg) | ![Vietnamese](docs/images/wikipe-tan-vi.jpg) | ![Indonesian](docs/images/wikipe-tan-id.jpg) |

| Urdu | German |
| --- | --- |
| ![Urdu](docs/images/wikipe-tan-ur.jpg) | ![German](docs/images/wikipe-tan-de.jpg) |

</details>

*Original Wikipe-tan illustration by Kasuga, from [Wikipedia's Manga article](https://en.wikipedia.org/wiki/Manga) via Wikimedia Commons — licensed under [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/). The translated screenshots are modified derivatives of the original.*

---

## ✨ Features

- Automatic translation (Pro) — open a manga page on an allowed site and the translated version appears in place, no button click needed. Free for 40 images a day; unlimited with Pro.
- Manual translation is always free — click Translate, right-click an image, or long-press it on a phone. Manual translation never counts toward the daily limit, with or without Pro.
- Every picture on the page — auto-translate handles all pictures on a page (up to 50 per run), not just the main image.
- Pre-translate the next page (Pro) — while you read the current page, the next page's picture is translated in the background, so it is ready the moment you open it (one picture only; on by default, turn it off in Settings). Free for 40 images a day; unlimited with Pro.
- Engine failover — if the selected translation engine fails, or returns text in the wrong language, the extension automatically falls back to Google Translate, keeping the bubbles that already translated correctly. Free, always on.
- OCR (testing) — a fast test OCR engine for Japanese pages. Turn it on in Settings, under Debug. Much faster on phones.
- One tab at a time — while one tab is translating, the other tab's Translate is grayed out. Cancel reads "Cancel other tab".
- Right-click any image — choose "Send to Comic Translate 4 Free" to translate a specific picture, even one smaller than the minimum size. On a phone, long-press the image and tap the pill that appears.
- 114 target languages via Google Translate, Gemini, or your own local LM Studio server.
- Source language auto-detect — Japanese, English, Simplified/Traditional Chinese identified automatically from the OCR'd text.
- Long-strip / webtoon support — tall pages are processed in overlapping segments so text stays sharp.
- 22 UI languages — the extension interface follows your browser's language setting.
- Target language defaults to your browser's language — change it anytime in Settings.
- Master switch — one switch in the popup turns the extension fully off or on.
- Vertical-text switch — in Settings, choose vertical columns or horizontal lines for tall bubbles in Chinese, Japanese, or Korean.
- Feedback page — send feedback from the extension; an uninstall feedback page asks what went wrong.
- Guide page — a first-run guide walks through model download, site access, the master switch, languages, and Gemini setup; reopen it anytime from Settings.

### 🔒 Privacy

- The AI runs on your machine. Bubble detection, OCR, and inpainting all run locally in your browser. Detection and OCR run via WebAssembly. Inpainting runs on GPU on Chrome (with WebAssembly fallback), and via WebAssembly on Firefox. Your pages never leave your device.
- Only translated text is sent out — just the extracted strings go to the translation service you choose (Google Translate / Gemini / your local LM Studio).
- No account, no tracking, no telemetry. All settings and cached models stay in your browser's local storage.

---

## 🚀 Installation

Chrome / Edge / Brave:

[Install from the Chrome Web Store](https://chromewebstore.google.com/detail/pndooikgcenncdohfggodonniihplppj) — one click, automatic updates.

Firefox:

[Install from Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/comic-translate-4-free/) — one click, automatic updates.

After installing, the models download automatically in the background (~350 MB: detector, OCR, inpainter). They're cached in the browser and verified by SHA-256 checksum. If a translation starts before they finish, it waits for them.


---

## 💡 How to Use

1. Allow the site first — click the extension icon and press Allow this site (or enable ALLOW ALL SITES). Translation only runs where you've granted permission.


   ![Allow one site from the popup](docs/images/guide-allow-site.gif)

2. Reload the manga page — it starts translating automatically when the page loads. A pill in the top-right shows live progress (Capturing → Detecting → OCR → …).
3. Done — the page's pictures are replaced in place with the translated versions.

Tips:
- Right-click any image → Send to Comic Translate 4 Free to translate just that picture.


  ![Right-click a picture, choose Send to Comic Translate 4 Free](docs/images/guide-right-click.gif)

  ![Long-press on your phone, tap Translate this image](docs/images/guide-long-press.gif)

- Master switch — the switch next to the name in the popup turns everything on or off.

  ![Master switch in the popup](docs/images/guide-master-switch.gif)

- Tall bubbles in Chinese, Japanese, or Korean — the vertical-text switch in Settings chooses vertical columns or horizontal lines.

  ![Vertical or horizontal text in tall bubbles](docs/images/guide-vertical-text.gif)

- If a site blocks downloads (HTTP 403), the extension automatically retries via a background tab.
- Pick your translation engine in Settings: Google Translate (no key), Gemini (key required, recommended — better manga translation), or LM Studio (local server).

---

## 🔑 Get a Gemini API key

Gemini gives the best manga translations. To use it as the translation engine:

1. Open the [Google AI Studio](https://aistudio.google.com/apikey) API keys page. For new users, Google creates a default key for you.
2. Click the copy icon on the “Default Gemini API Key” row.

![Copy the key in Google AI Studio](docs/images/guide-gemini-copy-key.gif)

3. Paste it into the Gemini API key field in the extension's Settings, then click "Check Gemini connection"
4. Pick Gemini as the translation engine in Settings

![Paste the key in Settings](docs/images/guide-gemini-paste-key.gif)


---

## 💎 Pro

Auto-translate and pre-translate are Pro features — free for 40 images a day, unlimited with a Pro subscription. Only finished auto-translated and pre-translated images count, one per image whatever its height. Manual translation is always free and unlimited, and never counts.

- Buy a license key, paste it into the License key field in the extension's Settings, and click Activate Pro. The key works on 5 browsers.
- When you hit the 40-image free limit, a popup reminds you once a day. After you rate the extension, Get Pro offers you a discount code — tap it to copy the code and open checkout.

---

## ⚠️ Known Issues

- No Korean OCR yet — source languages are Japanese, English, and Simplified/Traditional Chinese. (Korean remains available as a translation target.)
- Large sessions — translating dozens of images in one session can restart the extension in the background. If that happens, the run resumes automatically from where it left off.
- Firefox — models run in the background page (no offscreen documents), sharing memory with everything else. Restart the browser if you see "no available backend found".
- Firefox is slower than Chrome — Firefox extensions cannot use shared memory for multi-threading (SharedArrayBuffer), so the model runs on one CPU thread. This is a Firefox platform limit, not an extension bug ([Mozilla bug 1673477](https://bugzilla.mozilla.org/show_bug.cgi?id=1673477)).
- Google Translate uses the unofficial free endpoint and may be rate-limited.

---

## 📄 Third-party notices

This project is inspired by [ogkalu2/comic-translate](https://github.com/ogkalu2/comic-translate) — the bubble/text detector and the manga-finetuned LaMa inpainter are its ONNX exports, and the inference logic is ported from it. (OCR uses [Baberu](https://huggingface.co/genshiai-daichi/baberu-ocr) by genshiai-daichi.)

Bundled libraries, ported code, and runtime-downloaded models are listed with their licenses in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

PolyForm Noncommercial License 1.0.0 — see [LICENSE](LICENSE).
