// Shared Gemini key demo markup (James, 2026-12-23): the guide Gemini
// section and the Settings empty-key setup modal both render this exact
// HTML (styled by gemini-demo.css), so they can never drift apart.
// Classic script: runs before i18n.js/options.js/welcome.js, filling
// every [data-gemini-demo] placeholder; ctApplyI18n() then localizes
// the data-i18n labels inside. Placeholders only — never a real
// account, project, or key. Google Translate is always the full name
// (Gemini is Google too).
document.querySelectorAll('[data-gemini-demo]').forEach(el => {
  el.innerHTML = `
  <ol class="gemini-steps">
    <li><span data-i18n="gemini_setup_step1">Open the Google AI Studio API keys page. For new users, Google creates a default key for you.</span> <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">aistudio.google.com/apikey</a></li>
    <li data-i18n="welcome_gemini_step2">Click the copy icon on the “Default Gemini API Key” row.</li>
  </ol>
  <div class="gemini-demos">
    <figure class="demo">
      <div class="stage stage-gemini" dir="ltr" aria-hidden="true">
        <div class="ais">
          <div class="ais-side">
            <div class="ais-logo"><b>✦</b> Google AI Studio</div>
            <div class="ais-back">‹ Dashboard</div>
            <div class="ais-sect">PROJECT</div>
            <div class="ais-item sel"><span class="ic">⚿</span>API Keys</div>
            <div class="ais-item"><span class="ic">🗀</span>Projects</div>
            <div class="ais-sect">USAGE &amp; BILLING</div>
            <div class="ais-item"><span class="ic">◔</span>Usage</div>
            <div class="ais-item"><span class="ic">◐</span>Rate Limit</div>
            <div class="ais-item"><span class="ic">$</span>Spend</div>
            <div class="ais-item"><span class="ic">▭</span>Billing</div>
            <div class="ais-sect">OBSERVE</div>
            <div class="ais-item"><span class="ic">◎</span>Agents</div>
            <div class="ais-item"><span class="ic">☰</span>Logs</div>
            <div class="ais-item">Changelog ↗</div>
            <div class="ais-getstarted">▦ ✦ Get started ⌃</div><div class="ais-iconrow"><span>🔔</span><span>⚙</span><span>⌕</span><span>⚿</span></div><div class="ais-account"><span class="ais-avatar">Y</span>you@example.com</div>
          </div>
          <div class="ais-main">
            <div class="ais-top"><h4>API Keys</h4><span class="ais-quick">API quickstart</span><span class="ais-create">⚿ Create API key</span></div>
            <div class="ais-controls"><span>Group by</span><span class="ais-pill sel">• API Key</span><span class="ais-pill">Project</span><span class="sp"></span><span>Filter by</span><span class="ais-pill">All projects ▾</span></div>
            <div class="ais-table">
              <div class="ais-trow head"><span>Key</span><span>Project</span><span>Created</span><span>Billing Tier</span><span></span></div>
              <div class="ais-trow"><span><span class="ais-key">…abcd</span><div class="ais-sub">Default Gemini API Key</div></span><span><span class="ais-proj">Default Gemini Project</span><div class="ais-sub">my-project-123</div></span><span>Dec 23, 2026</span><span><span class="ais-proj">Set up billing</span><div class="ais-sub">Free tier</div></span><span class="ais-actions"><span class="ais-copyic">⧉<span class="ring ring-copy"></span></span><span class="ais-copied">✓</span> $ ▥ ☰ ⋮</span></div>
            </div>
            <div class="ais-sparkle">✦</div><div class="ais-help">Can't find your API keys here?<br><span class="ais-pill">Import projects</span></div>
          </div>
        </div>
        <svg class="cursor cursor-g1" viewBox="0 0 24 24"><path d="M5 3 L19 12 L12.5 13.5 L15.5 20 L12.8 21.4 L9.8 15 L5.5 18.5 Z" fill="#fff" stroke="#111" stroke-width="1.4"/></svg>
      </div>
      <figcaption><b data-i18n="welcome_demo_gemini_copy_title">Copy the key in Google AI Studio</b><span class="caption-step" data-i18n="welcome_demo_gemini_copy_step1">1. Google creates a default key for new users.</span><span class="caption-step" data-i18n="welcome_demo_gemini_copy_step2">2. Click the copy icon to copy it.</span></figcaption>
    </figure>
    <ol class="gemini-steps gemini-steps34" start="3">
      <li data-i18n="welcome_gemini_step3">Paste it into the Gemini API key field in the extension's Settings, then click “Check Gemini connection”.</li>
      <li data-i18n="welcome_gemini_step4">Pick Gemini as the translation engine in Settings.</li>
    </ol>
    <figure class="demo">
      <div class="stage stage-gemini" dir="ltr" aria-hidden="true">
        <div class="setpage">
          <div class="set-nav">
            <span data-i18n="site_whitelist">Site access</span>
            <span data-i18n="languages">Languages</span>
            <span data-i18n="translation_backend">Translating engine</span>
            <span data-i18n="automation">Automation</span>
            <span data-i18n="models">Models</span>
            <span data-i18n="pagecache_title">Translated page cache</span>
            <span data-i18n="support_title">About this project</span>
          </div>
          <div class="set-main">
            <div class="set-h1"><b><span data-i18n="appName">Comic Translate 4 Free</span> — <span data-i18n="options_title">Settings</span> <span class="set-saved" data-i18n="saved">Saved ✓</span></b></div>
            <div class="set-h2" data-i18n="translation_backend">Translating engine</div>
            <div class="set-row"><label data-i18n="backend">Translating engine</label><span class="set-ctl"><span class="engine-google" data-i18n="backend_google_opt">Google Translate (no key)</span><span class="engine-gemini" data-i18n="backend_gemini_opt">Gemini (key required, recommended)</span><span class="chev">▾</span><span class="ring ring-engine"></span></span></div>
            <p class="set-hint" data-i18n="backend_google_note">Google Translate needs no key and no setup.</p>
            <div class="set-row"><label data-i18n="gemini_key">Gemini API key</label><span class="set-ctl"><span class="set-dots">••••••••••••••••</span><span class="ring ring-keyfield"></span></span></div>
            <div class="set-row"><label></label><span class="set-btn"><span data-i18n="check_gemini">Check Gemini connection</span><span class="ring ring-checkbtn"></span></span><span class="set-result">✓</span></div>
            <div class="set-h2" data-i18n="automation">Automation</div>
          </div>
        </div>
        <svg class="cursor cursor-g2" viewBox="0 0 24 24"><path d="M5 3 L19 12 L12.5 13.5 L15.5 20 L12.8 21.4 L9.8 15 L5.5 18.5 Z" fill="#fff" stroke="#111" stroke-width="1.4"/></svg>
      </div>
      <figcaption><b data-i18n="welcome_demo_gemini_paste_title">Paste the key in Settings</b><span class="caption-step" data-i18n="welcome_demo_gemini_paste_step1">1. Paste the key, then click “Check Gemini connection”.</span><span class="caption-step" data-i18n="welcome_demo_gemini_paste_step2">2. Pick Gemini as the translating engine.</span></figcaption>
    </figure>
  </div>
`;
});
