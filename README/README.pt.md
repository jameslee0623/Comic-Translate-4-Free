# Comic Translate 4 Free

Language: [English](../README.md) · [हिन्दी](README.hi.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [Español](README.es.md) · [العربية](README.ar.md) · [Français](README.fr.md) · [বাংলা](README.bn.md) · [Português](README.pt.md) · [Русский](README.ru.md) · [Tiếng Việt](README.vi.md) · [Bahasa Indonesia](README.id.md) · [اردو](README.ur.md) · [Deutsch](README.de.md) · [Română](README.ro.md)

Leia mangá no seu idioma — direto no navegador.

Comic Translate 4 Free traduz mangá e quadrinhos automaticamente enquanto você navega. Ele lê japonês, inglês, chinês simplificado/tradicional (detecção automática) e traduz para 114 idiomas. Abra uma página e a versão traduzida substitui a imagem original no lugar — com os balões de fala preenchidos com o seu idioma.

### 📸 Antes e depois

| Antes (japonês) | Depois (português) |
| --- | --- |
| ![Página de mangá original em japonês](../docs/images/wikipe-tan-original.jpg) | ![Traduzida para o português](../docs/images/wikipe-tan-pt.jpg) |

<details>
<summary>Ver traduções em mais 14 idiomas</summary>

| hindi | coreano | chinês simplificado |
| --- | --- | --- |
| ![Hindi](../docs/images/wikipe-tan-hi.jpg) | ![Korean](../docs/images/wikipe-tan-ko.jpg) | ![Simplified Chinese](../docs/images/wikipe-tan-zh-CN.jpg) |

| chinês tradicional | espanhol | árabe |
| --- | --- | --- |
| ![Traditional Chinese](../docs/images/wikipe-tan-zh-TW.jpg) | ![Spanish](../docs/images/wikipe-tan-es.jpg) | ![Arabic](../docs/images/wikipe-tan-ar.jpg) |

| francês | bengali | português |
| --- | --- | --- |
| ![French](../docs/images/wikipe-tan-fr.jpg) | ![Bengali](../docs/images/wikipe-tan-bn.jpg) | ![Portuguese](../docs/images/wikipe-tan-pt.jpg) |

| russo | vietnamita | indonésio |
| --- | --- | --- |
| ![Russian](../docs/images/wikipe-tan-ru.jpg) | ![Vietnamese](../docs/images/wikipe-tan-vi.jpg) | ![Indonesian](../docs/images/wikipe-tan-id.jpg) |

| urdu | alemão |
| --- | --- |
| ![Urdu](../docs/images/wikipe-tan-ur.jpg) | ![German](../docs/images/wikipe-tan-de.jpg) |

</details>

*Ilustração Wikipe-tan original por Kasuga, do [artigo Manga da Wikipedia](https://en.wikipedia.org/wiki/Manga) via Wikimedia Commons — licenciada sob [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/). As capturas traduzidas são obras derivadas modificadas do original.*

---

## ✨ Recursos

- Tradução automática (Pro) — abra uma página de mangá em um site permitido e a versão traduzida aparece no lugar, sem precisar clicar em nenhum botão. Grátis para 40 imagens por dia; ilimitado com o Pro.
- A tradução manual é sempre gratuita — clique em Traduzir, clique com o botão direito em uma imagem ou pressione-a longamente no celular. A tradução manual nunca conta para o limite diário, com ou sem o Pro.
- Cada imagem na página — a tradução automática cuida de todas as imagens da página (até 50 por execução), não apenas a imagem principal.
- Pré-traduzir a próxima página (Pro) — enquanto você lê a página atual, a imagem da próxima página é traduzida em segundo plano, então já está pronta quando você a abre (apenas uma imagem; ativado por padrão, pode ser desativado nas Configurações). Grátis para 40 imagens por dia; ilimitado com o Pro.
- Failover de mecanismo — se o mecanismo de tradução selecionado falhar ou devolver texto no idioma errado, a extensão volta automaticamente para o Google Translate, mantendo os balões que já foram traduzidos corretamente. Grátis, sempre ativado.
- OCR (testing) — um mecanismo de OCR de teste rápido para páginas em japonês. Ative-o em Configurações, em Depuração. Bem mais rápido em celulares.
- Uma aba por vez — enquanto uma aba está traduzindo, o botão Traduzir da outra aba fica esmaecido. O botão Cancelar mostra "Cancel other tab".
- Clique com o botão direito em qualquer imagem — escolha "Enviar para Comic Translate 4 Free" para traduzir uma imagem específica, mesmo que seja menor que o tamanho mínimo. No celular, pressione a imagem longamente e toque na pílula que aparece.
- 114 idiomas de destino via Google Translate, Gemini ou o seu próprio servidor local LM Studio.
- Detecção automática do idioma de origem — japonês, inglês, chinês simplificado/tradicional identificados automaticamente a partir do texto lido por OCR.
- Suporte a tiras longas / webtoon — páginas altas são processadas em segmentos sobrepostos para que o texto fique nítido.
- 22 idiomas de interface — a interface da extensão segue a configuração de idioma do seu navegador.
- O idioma de destino usa por padrão o idioma do seu navegador — altere-o a qualquer momento em Configurações.
- Interruptor principal — um interruptor no popup desliga ou liga a extensão por completo.

### 🔒 Privacidade

- A IA roda na sua máquina. A detecção de balões, o OCR e o inpainting rodam todos localmente no seu navegador. A detecção e o OCR rodam via WebAssembly. O inpainting roda na GPU no Chrome (com fallback para WebAssembly) e via WebAssembly no Firefox. Suas páginas nunca saem do seu dispositivo.
- Apenas o texto traduzido é enviado — apenas as strings extraídas vão para o serviço de tradução que você escolher (Google Translate / Gemini / seu LM Studio local).
- Sem conta, sem rastreamento, sem telemetria. Todas as configurações e modelos em cache ficam no armazenamento local do seu navegador.

---

## 🚀 Instalação

Chrome / Edge / Brave:

[Instalar da Chrome Web Store](https://chromewebstore.google.com/detail/pndooikgcenncdohfggodonniihplppj) — um clique, atualizações automáticas.

Firefox:

[Instalar do Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/comic-translate-4-free/) — um clique, atualizações automáticas.

Após instalar, os modelos são baixados automaticamente em segundo plano (~350 MB: detector, OCR, inpainter). Eles ficam em cache no navegador e são verificados por checksum SHA-256. Se uma tradução começar antes de os modelos terminarem de baixar, ela espera por eles.


---

## 💡 Como usar

1. Permita o site primeiro — clique no ícone da extensão e pressione Permitir este site (ou ative Permitir todos os sites). A tradução só roda onde você concedeu permissão.


   ![Allow one site from the popup](../docs/images/guide-allow-site.gif)

2. Recarregue a página do mangá — ela começa a traduzir automaticamente ao carregar. Uma pílula no canto superior direito mostra o progresso ao vivo (Capturing → Detecting → OCR → …).
3. Pronto — as imagens da página são substituídas no lugar pelas versões traduzidas.

Dicas:
- Clique com o botão direito em qualquer imagem → Enviar para Comic Translate 4 Free para traduzir só aquela imagem.


  ![Right-click a picture, choose Send to Comic Translate 4 Free](../docs/images/guide-right-click.gif)

  ![Long-press on your phone, tap Translate this image](../docs/images/guide-long-press.gif)

- Master switch — the switch next to the name in the popup turns everything on or off.

  ![Master switch in the popup](../docs/images/guide-master-switch.gif)

- Tall bubbles in Chinese, Japanese, or Korean — the vertical-text switch in Settings chooses vertical columns or horizontal lines.

  ![Vertical or horizontal text in tall bubbles](../docs/images/guide-vertical-text.gif)

- Se um site bloquear downloads (HTTP 403), a extensão tenta novamente automaticamente por meio de uma aba em segundo plano.
- Escolha seu mecanismo de tradução em Configurações: Google Translate (sem chave), Gemini (chave necessária, recomendado — melhor tradução de mangá) ou LM Studio (servidor local).

---

## 🔑 Obter uma chave de API do Gemini

O Gemini oferece as melhores traduções de mangá. Para usá-lo como mecanismo de tradução:

1. Abra a página de chaves de API do [Google AI Studio](https://aistudio.google.com/apikey). Para novos usuários, o Google cria uma chave padrão para você.
2. Clique no ícone de copiar na linha “Default Gemini API Key”.

![Copy the key in Google AI Studio](../docs/images/guide-gemini-copy-key.gif)

3. Cole-a no campo Chave de API do Gemini nas Configurações da extensão e clique em "Testar conexão do Gemini"
4. Escolha Gemini como mecanismo de tradução em Configurações

![Paste the key in Settings](../docs/images/guide-gemini-paste-key.gif)


---

## 💎 Pro

A tradução automática e a pré-tradução são recursos Pro — grátis para 40 imagens por dia, ilimitadas com uma assinatura Pro. Apenas as imagens de tradução automática e pré-tradução concluídas contam, uma por imagem, seja qual for a sua altura. A tradução manual é sempre gratuita e ilimitada, e nunca conta.

- Compre uma chave de licença, cole-a no campo Chave de licença nas Configurações da extensão e clique em Activate Pro. A chave funciona em 5 navegadores.
- Quando você atingir o limite gratuito de 40 imagens, um popup lembrará você uma vez por dia. Depois de avaliar a extensão, o botão Get Pro oferece um código de desconto — toque nele para copiar o código e abrir o checkout.

---

## ⚠️ Problemas conhecidos

- Ainda não há OCR de coreano — os idiomas de origem são japonês, inglês e chinês simplificado/tradicional. (O coreano continua disponível como idioma de tradução.)
- Sessões grandes — traduzir dezenas de imagens em uma sessão pode reiniciar a extensão em segundo plano. Se isso acontecer, a execução retoma automaticamente de onde parou.
- Firefox — os modelos rodam na página de fundo (sem documentos offscreen), compartilhando memória com todo o resto. Reinicie o navegador se vir "no available backend found".
- O Firefox é mais lento que o Chrome — as extensões do Firefox não podem usar memória compartilhada para multithreading (SharedArrayBuffer), então o modelo roda em um único thread de CPU. Isso é um limite da plataforma Firefox, não um bug da extensão. ([Bug da Mozilla 1673477](https://bugzilla.mozilla.org/show_bug.cgi?id=1673477)).
- O Google Translate usa o endpoint gratuito não oficial e pode ter limite de taxa.

---

## 📄 Avisos de terceiros

Este projeto é inspirado em [ogkalu2/comic-translate](https://github.com/ogkalu2/comic-translate) — o detector de balões/texto e o inpainter LaMa treinado com mangá são suas exportações ONNX, e a lógica de inferência foi portada dele. (O OCR usa [Baberu](https://huggingface.co/genshiai-daichi/baberu-ocr) de genshiai-daichi.)

As bibliotecas incluídas, o código portado e os modelos baixados em tempo de execução estão listados com suas licenças em [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md).

PolyForm Noncommercial License 1.0.0 — ver [LICENSE](../LICENSE).
