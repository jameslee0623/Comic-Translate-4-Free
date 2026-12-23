# Comic Translate 4 Free

语言： [English](../README.md) · [हिन्दी](README.hi.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [Español](README.es.md) · [العربية](README.ar.md) · [Français](README.fr.md) · [বাংলা](README.bn.md) · [Português](README.pt.md) · [Русский](README.ru.md) · [Tiếng Việt](README.vi.md) · [Bahasa Indonesia](README.id.md) · [اردو](README.ur.md) · [Deutsch](README.de.md) · [Română](README.ro.md)

用你的语言读漫画——就在浏览器中。

Comic Translate 4 Free 会在你浏览时自动翻译漫画和连环画页面。它能识别日语、英语、简体和繁体中文（自动检测），并翻译成 114 种语言。打开一个页面，翻译后的版本就会在原地替换原始图片——对话气泡里填满你的语言。

### 📸 翻译前后对比

| 之前（日语） | 之后（简体中文） |
| --- | --- |
| ![原版日语漫画页面](../docs/images/wikipe-tan-original.jpg) | ![翻译成简体中文](../docs/images/wikipe-tan-zh-CN.jpg) |

<details>
<summary>查看其他 14 种语言的翻译</summary>

| Hindi | Korean | Simplified Chinese |
| --- | --- | --- |
| ![Hindi](../docs/images/wikipe-tan-hi.jpg) | ![Korean](../docs/images/wikipe-tan-ko.jpg) | ![Simplified Chinese](../docs/images/wikipe-tan-zh-CN.jpg) |

| Traditional Chinese | Spanish | Arabic |
| --- | --- | --- |
| ![Traditional Chinese](../docs/images/wikipe-tan-zh-TW.jpg) | ![Spanish](../docs/images/wikipe-tan-es.jpg) | ![Arabic](../docs/images/wikipe-tan-ar.jpg) |

| French | Bengali | Portuguese |
| --- | --- | --- |
| ![French](../docs/images/wikipe-tan-fr.jpg) | ![Bengali](../docs/images/wikipe-tan-bn.jpg) | ![Portuguese](../docs/images/wikipe-tan-pt.jpg) |

| Russian | Vietnamese | Indonesian |
| --- | --- | --- |
| ![Russian](../docs/images/wikipe-tan-ru.jpg) | ![Vietnamese](../docs/images/wikipe-tan-vi.jpg) | ![Indonesian](../docs/images/wikipe-tan-id.jpg) |

| Urdu | German |
| --- | --- |
| ![Urdu](../docs/images/wikipe-tan-ur.jpg) | ![German](../docs/images/wikipe-tan-de.jpg) |

</details>

*Wikipe-tan 原画由 Kasuga 创作，取自[维基百科 Manga 条目](https://en.wikipedia.org/wiki/Manga)，经 Wikimedia Commons 发布 — 采用 [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) 许可。翻译后的截图为原图的修改衍生作品。*

---

## ✨ 功能

- 自动翻译 (Pro) — 在已允许的网站上打开漫画页面，翻译后的版本就会在原地出现，无需点击按钮。每天免费 40 张图片；Pro 无限量。
- 手动翻译始终免费 — 点击 Translate、右键点击图片，或在手机上长按图片。手动翻译从不计入每日上限，无论是否有 Pro。
- 页面上的每张图片 — 自动翻译会处理页面上的所有图片（每次最多 50 张），而不仅仅是主图。
- 预先翻译下一页 (Pro) — 在您阅读当前页时，下一页的图片会在后台翻译好，打开时即可直接查看（仅限一幅图片；默认开启，可在设置中关闭）。每天免费 40 张图片；Pro 无限量。
- 引擎故障转移 — 如果所选翻译引擎失败，或返回了错误语言的文本，扩展会自动回退到 Google Translator，并保留已经翻译正确的气泡。免费，始终开启。
- OCR（测试版）— 一个用于日语页面的快速测试版 OCR 引擎。在设置中的 Debug 下开启。在手机上快得多。
- 一次只翻译一个标签页 — 当一个标签页正在翻译时，另一个标签页的 Translate 会变灰。Cancel 上显示 "Cancel other tab"。
- 右键点击任意图片 — 选择“发送到 Comic Translate 4 Free”来翻译特定图片，即使它小于最小尺寸也可以。在手机上，长按图片并点按出现的气泡。
- 通过 Google Translator、Gemini 或你自己的本地 LM Studio 服务器，支持 114 种目标语言。
- 源语言自动检测 — 根据 OCR 识别的文本自动识别日语、英语、简体/繁体中文。
- 长条 / 网络漫画支持 — 高页面按重叠分段处理，文字保持清晰。
- 22 种界面语言 — 扩展界面遵循浏览器的语言设置。
- 目标语言默认为浏览器语言 — 可在设置中随时更改。
- 总开关 — 弹窗中的一个开关即可完全关闭或开启扩展。

### 🔒 隐私

- AI 在你的电脑上运行。气泡检测、OCR 和修复填充（inpainting）都在浏览器中本地运行。检测和 OCR 通过 WebAssembly 运行。修复填充在 Chrome 上通过 GPU 运行（可回退到 WebAssembly），在 Firefox 上通过 WebAssembly 运行。你的页面永远不会离开你的设备。
- 只有翻译后的文本会被发送出去 — 只有提取出的字符串会发送到你选择的翻译服务（Google / Gemini / 你本地的 LM Studio）。
- 无账号、无追踪、无遥测。所有设置和缓存的模型都保留在浏览器的本地存储中。

---

## 🚀 安装

Chrome / Edge / Brave：

[从 Chrome Web Store 安装](https://chromewebstore.google.com/detail/pndooikgcenncdohfggodonniihplppj) —— 一键安装，自动更新。

Firefox:

[从 Firefox 附加组件安装](https://addons.mozilla.org/en-US/firefox/addon/comic-translate-4-free/) — 一键安装，自动更新。

安装后，模型会在后台自动下载（约 350 MB：检测器、OCR、修复器）。它们会缓存在浏览器中，并通过 SHA-256 校验和验证。如果翻译在模型下载完成前开始，翻译会等模型下载完成。


---

## 💡 使用方法

1. 先允许该网站 — 点击扩展图标，按允许此网站（或启用允许所有网站）。翻译只在你授予权限的地方运行。


   ![Allow one site from the popup](../docs/images/guide-allow-site.gif)

2. 重新加载漫画页面 — 页面加载时会自动开始翻译。右上角的气泡会显示实时进度（Capturing → Detecting → OCR → …）。
3. 完成 — 页面图片会在原地替换为翻译后的版本。

小贴士：
- 右键点击任意图片 → 发送到 Comic Translate 4 Free，只翻译那张图片。


  ![Right-click a picture, choose Send to Comic Translate 4 Free](../docs/images/guide-right-click.gif)

  ![Long-press on your phone, tap Translate this image](../docs/images/guide-long-press.gif)

- Master switch — the switch next to the name in the popup turns everything on or off.

  ![Master switch in the popup](../docs/images/guide-master-switch.gif)

- Tall bubbles in Chinese, Japanese, or Korean — the vertical-text switch in Settings chooses vertical columns or horizontal lines.

  ![Vertical or horizontal text in tall bubbles](../docs/images/guide-vertical-text.gif)

- 如果某个网站阻止下载（HTTP 403），扩展会通过后台标签页自动重试。
- 在设置中选择你的翻译引擎：Google Translator（无需密钥）、Gemini（需要密钥，推荐使用——漫画翻译效果更好）或 LM Studio（本地服务器）。

---

## 🔑 获取 Gemini API 密钥

Gemini 的漫画翻译效果最好。要将其用作翻译引擎：

1. 打开 [Google AI Studio](https://aistudio.google.com/apikey) API 密钥页面。新用户 Google 会为你创建一个默认密钥。
2. 点击“Default Gemini API Key”行上的复制图标。
3. 把它粘贴到扩展设置里的 Gemini API 密钥字段，然后点击“检查 Gemini 连接”
4. 在设置中选择 Gemini 作为翻译引擎。

![Copy the key in Google AI Studio](../docs/images/guide-gemini-copy-key.gif)

![Paste the key in Settings](../docs/images/guide-gemini-paste-key.gif)


---

## 💎 Pro

自动翻译和预先翻译是 Pro 功能——每天免费 40 张图片，订阅 Pro 后无限量。只有已完成的自动翻译和预先翻译图片才会计数，一张图片计为一张，无论它有多高。手动翻译始终免费且无限量，从不计数。

- 购买许可证密钥，将其粘贴到扩展设置中的 License key 字段，然后点击 Activate Pro。该密钥可在 5 个浏览器上使用。
- 当你达到 40 张图片的免费上限时，弹窗每天会提醒你一次。给扩展评分后，Get Pro 会为你提供一个折扣码——点按它即可复制折扣码并打开结账页面。

---

## ⚠️ 已知问题

- 暂无韩语 OCR — 源语言为日语、英语和简体/繁体中文。（韩语仍可作为翻译目标语言使用。）
- 大型会话 — 在一次会话中翻译数十张图片可以在后台重启扩展。如果发生这种情况，运行会自动从中断处恢复。
- Firefox — 模型在后台页面中运行（没有离屏文档），与其他所有内容共享内存。如果看到“no available backend found”，请重新启动浏览器。
- Firefox 比 Chrome 慢 — Firefox 扩展无法使用共享内存进行多线程处理（SharedArrayBuffer），因此模型只在一个 CPU 线程上运行。这是 Firefox 平台的限制，不是扩展的错误。([Mozilla 错误 1673477](https://bugzilla.mozilla.org/show_bug.cgi?id=1673477))
- Google Translator 使用非官方免费端点，可能会受到速率限制。

---

## 📄 第三方声明

本项目受 [ogkalu2/comic-translate](https://github.com/ogkalu2/comic-translate) 启发 — 气泡/文本检测器和漫画微调的 LaMa 修复器是它的 ONNX 导出，推理逻辑也是从它移植而来。（OCR 使用 genshiai-daichi 的 [Baberu](https://huggingface.co/genshiai-daichi/baberu-ocr)。）

捆绑的库、移植的代码和运行时下载的模型及其许可证列在 [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) 中。

PolyForm Noncommercial License 1.0.0 — 见 [LICENSE](../LICENSE)。
