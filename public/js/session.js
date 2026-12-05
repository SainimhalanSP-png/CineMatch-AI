// Account layer for the workspace: who is signed in, how much of the monthly
// allowance is left, and the upgrade dialog. Loaded before the app's own
// scripts so the fetch/WebSocket hooks are in place first.
(function () {
  'use strict';

  const state = { user: null, usage: null, plans: null, rates: null };
  const listeners = [];
  const nativeFetch = window.fetch.bind(window);

  const fmt = (n) => {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(n % 1e6 ? 1 : 0) + 'M';
    if (n >= 1e3) return Math.round(n / 1e3) + 'K';
    return String(n);
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const initials = (u) => (u?.name || u?.email || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();

  function toLogin() {
    const next = location.pathname + location.search;
    location.href = '/login' + (next && next !== '/' ? '?next=' + encodeURIComponent(next) : '');
  }

  // Guests can open the sign-up page while still signed in as a guest.
  function toSignup() { location.href = '/signup'; }

  function setUsage(usage) {
    if (!usage) return;
    state.usage = usage;
    listeners.forEach((fn) => fn(state));
  }

  async function refresh() {
    const r = await nativeFetch('/api/auth/me', { credentials: 'same-origin' });
    if (r.status === 401) return toLogin();
    if (!r.ok) return;
    const data = await r.json();
    state.user = data.user;
    setUsage(data.usage);
    try {
      // the existing Control panels read this for the support forms
      const key = 'cinematch_control_profile';
      const prev = JSON.parse(localStorage.getItem(key) || '{}');
      localStorage.setItem(key, JSON.stringify({ ...prev, name: data.user.name, email: data.user.email }));
    } catch {}
  }

  let refreshTimer = null;
  const refreshSoon = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 600); };

  // ---------- fetch hook ----------
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input?.url || '';
    const sameOrigin = url.startsWith('/') || url.startsWith(location.origin);
    const res = await nativeFetch(input, init);
    if (!sameOrigin || !url.includes('/api/') || url.includes('/api/auth/')) return res;

    if (res.status === 401) {
      toLogin();
      return res;
    }
    if (res.status === 402) {
      res.clone().json().then((d) => {
        if (d.code === 'NO_CREDITS') return openPaywall('credits', d);
        setUsage(d.usage); openPaywall('limit');
      }).catch(() => openPaywall('limit'));
      return res;
    }
    const method = (init?.method || input?.method || 'GET').toUpperCase();
    if (method === 'POST' && !url.includes('/api/billing/')) refreshSoon();
    return res;
  };

  // ---------- live voice hook ----------
  const NativeWS = window.WebSocket;
  function MeteredWS(url, protocols) {
    const ws = protocols === undefined ? new NativeWS(url) : new NativeWS(url, protocols);
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string' || !ev.data.includes('QUOTA_EXCEEDED')) return;
      document.getElementById('btn-stop-live')?.click();
      refresh().finally(() => openPaywall('limit'));
    });
    ws.addEventListener('close', (ev) => {
      if (ev.code === 4002) openPaywall('limit');
      else if (ev.code === 1006 && !state.user) refresh();
    });
    return ws;
  }
  MeteredWS.prototype = NativeWS.prototype;
  ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach((k) => { MeteredWS[k] = NativeWS[k]; });
  window.WebSocket = MeteredWS;

  // ---------- local currency estimate ----------
  const REGION_CURRENCY = {
    IN: 'INR', US: 'USD', GB: 'GBP', IE: 'EUR', DE: 'EUR', FR: 'EUR', ES: 'EUR', IT: 'EUR', NL: 'EUR', BE: 'EUR', PT: 'EUR',
    AT: 'EUR', FI: 'EUR', GR: 'EUR', CA: 'CAD', AU: 'AUD', NZ: 'NZD', JP: 'JPY', CN: 'CNY', SG: 'SGD', MY: 'MYR', ID: 'IDR',
    PH: 'PHP', TH: 'THB', VN: 'VND', KR: 'KRW', HK: 'HKD', TW: 'TWD', AE: 'AED', SA: 'SAR', QA: 'QAR', PK: 'PKR', BD: 'BDT',
    LK: 'LKR', NP: 'NPR', BR: 'BRL', MX: 'MXN', AR: 'ARS', CL: 'CLP', CO: 'COP', ZA: 'ZAR', NG: 'NGN', KE: 'KES', EG: 'EGP',
    TR: 'TRY', IL: 'ILS', CH: 'CHF', SE: 'SEK', NO: 'NOK', DK: 'DKK', PL: 'PLN', CZ: 'CZK', HU: 'HUF', RO: 'RON', UA: 'UAH'
  };
  function localCurrency() {
    for (const tag of navigator.languages || [navigator.language]) {
      try {
        const region = new Intl.Locale(tag).maximize().region;
        if (region && REGION_CURRENCY[region]) return { region, currency: REGION_CURRENCY[region], tag };
      } catch {}
    }
    return null;
  }
  async function localPrice(usd) {
    const loc = localCurrency();
    if (!loc || loc.currency === 'USD') return '';
    if (!state.rates) {
      try { state.rates = (await (await nativeFetch('/api/billing/rates')).json()).rates || {}; } catch { state.rates = {}; }
    }
    const rate = state.rates[loc.currency];
    if (!rate) return '';
    const amount = new Intl.NumberFormat(loc.tag, { style: 'currency', currency: loc.currency, maximumFractionDigits: 0 }).format(usd * rate);
    return `about ${amount} / month`;
  }

  // ---------- paywall ----------
  let pw;
  function buildPaywall() {
    pw = document.createElement('div');
    pw.className = 'pw-backdrop';
    pw.setAttribute('role', 'dialog');
    pw.setAttribute('aria-modal', 'true');
    pw.innerHTML = `
      <div class="pw">
        <button class="cm-icon-btn pw-close" type="button" aria-label="Close">×</button>
        <div class="pw-head">
          <div class="pw-kicker" data-pw="kicker"></div>
          <h3 data-pw="title"></h3>
          <p data-pw="lede"></p>
        </div>
        <div class="pw-plans">
          <div class="pw-plan">
            <div class="pw-plan-name">Free</div>
            <div class="pw-price">$0<span>/ month</span></div>
            <div class="pw-local">&nbsp;</div>
            <ul class="pw-list">
              <li data-pw="free-tokens"></li>
              <li>Every studio tool, including video and music</li>
              <li>Library and history kept on your account</li>
            </ul>
            <button class="pw-btn ghost" type="button" data-pw="free-btn" disabled></button>
          </div>
          <div class="pw-plan is-pro">
            <div class="pw-plan-name">Pro <small>for working crews</small></div>
            <div class="pw-price" data-pw="pro-price"></div>
            <div class="pw-local" data-pw="pro-local">&nbsp;</div>
            <ul class="pw-list">
              <li data-pw="pro-tokens"></li>
              <li>Room for full-day continuity passes and pre-vis renders</li>
              <li>Manage or cancel any time from the billing portal</li>
            </ul>
            <button class="pw-btn primary" type="button" data-pw="pro-btn"></button>
          </div>
        </div>
        <div class="pw-err" data-pw="err"></div>
        <div class="pw-foot">You’re charged in US dollars through Creem, our payment partner. The local figure is an estimate; your bank converts the actual charge. Allowances reset on the 1st of each month.</div>
      </div>`;
    document.body.appendChild(pw);
    pw.addEventListener('click', (e) => { if (e.target === pw) closePaywall(); });
    pw.querySelector('.pw-close').addEventListener('click', closePaywall);
    pw.querySelector('[data-pw="pro-btn"]').addEventListener('click', onProClick);
    pw.querySelector('[data-pw="free-btn"]').addEventListener('click', toSignup);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pw.classList.contains('open')) closePaywall(); });
  }

  async function loadPlans() {
    if (!state.plans) {
      try { state.plans = await (await nativeFetch('/api/billing/plans')).json(); } catch { state.plans = null; }
    }
    return state.plans;
  }

  async function openPaywall(reason, info = {}) {
    if (!pw) buildPaywall();
    const plans = (await loadPlans()) || { free: { tokens: 50000 }, pro: { tokens: 2000000, price: 12 }, checkoutReady: false };
    const u = state.usage || {};
    const isPro = u.plan === 'pro';
    const isGuest = u.plan === 'guest';
    const $ = (k) => pw.querySelector(`[data-pw="${k}"]`);

    if (isGuest) {
      $('kicker').textContent = `Guest pass · ${fmt(Math.min(u.used, u.limit))} of ${fmt(u.limit)} tokens used`;
      $('title').textContent = reason === 'limit' ? 'That’s the end of the guest pass.' : 'You’re trying CineMatch as a guest.';
      $('lede').textContent = (reason === 'limit' ? 'Generation has stopped. ' : '')
        + `A free account gets ${fmt(plans.free.tokens)} tokens every month and keeps your library and history. It takes a few seconds, and no card is needed.`;
    } else if (reason === 'credits') {
      const c = plans.credits || {};
      $('kicker').textContent = `Generation credits · ${fmt(info.balance ?? 0)} left`;
      $('title').textContent = 'You’re out of generation credits.';
      $('lede').textContent = isPro
        ? `That needs ${fmt(info.cost || 0)} credits. Your Pro credits refill when your plan renews.`
        : `That needs ${fmt(info.cost || 0)} credits. Image and video tools run on credits: a storyboard frame is ${c.storyboard} and a video is ${c.video}. Pro adds ${fmt(c.proMonthly)} credits every month.`;
    } else if (reason === 'limit') {
      $('kicker').textContent = `${fmt(Math.min(u.used, u.limit))} of ${fmt(u.limit)} tokens used`;
      $('title').textContent = isPro ? 'That’s this month’s allowance.' : 'You’ve reached the free allowance.';
      $('lede').textContent = isPro
        ? 'Your Pro tokens for this month are used up. Generation has stopped and will pick up again on the 1st. Contact support if you need more before then.'
        : 'Generation has stopped for now. Move to Pro to keep working today, or wait for your free tokens to refill on the 1st.';
    } else {
      $('kicker').textContent = `${isPro ? 'Pro' : 'Free'} plan · ${fmt(u.used)} of ${fmt(u.limit)} tokens used this month`;
      $('title').textContent = isPro ? 'You’re on Pro.' : 'Plans';
      $('lede').textContent = isPro
        ? 'Thanks for backing CineMatch. You can change your card, download invoices or cancel from the billing portal.'
        : 'Free covers a few scenes a month. Pro is for when CineMatch is on set every day.';
    }

    $('free-tokens').textContent = `${fmt(plans.free.tokens)} tokens a month` + (plans.credits ? ` · ${fmt(plans.credits.freeStart)} image/video credits to start` : '');
    $('pro-tokens').textContent = `${fmt(plans.pro.tokens)} tokens a month` + (plans.credits ? ` · ${fmt(plans.credits.proMonthly)} image/video credits a month` : '');
    $('pro-price').innerHTML = `$${esc(plans.pro.price)}<span>/ month</span>`;
    const freeBtn = $('free-btn');
    freeBtn.textContent = isGuest ? 'Create free account' : isPro ? 'Included' : 'Current plan';
    freeBtn.disabled = !isGuest;
    freeBtn.classList.toggle('primary', isGuest);
    freeBtn.classList.toggle('ghost', !isGuest);
    $('err').classList.remove('show');

    const btn = $('pro-btn');
    btn.disabled = false;
    if (isGuest) {
      btn.textContent = 'Sign up to upgrade';
      btn.dataset.mode = 'signup';
    } else if (isPro) {
      btn.textContent = state.user?.hasBillingPortal ? 'Manage billing' : 'Current plan';
      btn.dataset.mode = state.user?.hasBillingPortal ? 'portal' : 'none';
    } else if (!plans.checkoutReady) {
      btn.textContent = 'Coming soon';
      btn.disabled = true;
      btn.dataset.mode = 'none';
    } else {
      btn.textContent = `Upgrade to Pro`;
      btn.dataset.mode = 'checkout';
    }

    $('pro-local').textContent = ' ';
    localPrice(plans.pro.price).then((t) => { if (t) $('pro-local').textContent = t; });

    pw.classList.add('open');
    btn.focus({ preventScroll: true });
  }

  function closePaywall() { pw?.classList.remove('open'); }

  async function onProClick(e) {
    const btn = e.currentTarget;
    const mode = btn.dataset.mode;
    if (mode === 'none') return;
    if (mode === 'signup') return toSignup();
    const err = pw.querySelector('[data-pw="err"]');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Opening checkout…';
    try {
      const r = await nativeFetch(mode === 'portal' ? '/api/billing/portal' : '/api/billing/checkout', { method: 'POST' });
      const d = await r.json();
      if (!r.ok || !d.url) throw new Error(d.error || 'Something went wrong.');
      location.href = d.url;
    } catch (ex) {
      err.textContent = ex.message;
      err.classList.add('show');
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  // ---------- header + drawer ----------
  function mountChrome() {
    const actions = document.querySelector('.cm-top-actions');
    if (actions && !document.getElementById('acctMeter')) {
      const meter = document.createElement('button');
      meter.id = 'acctMeter';
      meter.className = 'acct-meter';
      meter.type = 'button';
      meter.title = 'Plan and usage';
      meter.innerHTML = '<span class="acct-ring"></span><span data-a="left">—</span><span class="acct-plan" data-a="plan"></span>';
      meter.addEventListener('click', () => openPaywall('plans'));
      actions.prepend(meter);

      const av = document.createElement('button');
      av.id = 'acctAvatar';
      av.className = 'acct-avatar';
      av.type = 'button';
      av.title = 'Account';
      av.addEventListener('click', () => document.getElementById('cmMenuButton')?.click());
      actions.appendChild(av);
    }

    const status = document.querySelector('.cm-drawer-status');
    if (status && !document.getElementById('acctCard')) {
      const card = document.createElement('div');
      card.id = 'acctCard';
      card.className = 'acct-card';
      card.innerHTML = `
        <div class="acct-card-top">
          <div class="acct-avatar" data-a="initials"></div>
          <div style="min-width:0">
            <div class="acct-card-name" data-a="name"></div>
            <div class="acct-card-mail" data-a="email"></div>
          </div>
          <span class="acct-tag" data-a="tag"></span>
        </div>
        <div class="acct-bar"><i></i></div>
        <div class="acct-row"><span><b data-a="used"></b> used</span><span><b data-a="limit"></b> this month</span></div>`;
      status.remove();
      const body = document.querySelector('.cm-drawer-body');
      body.prepend(card);

      const group = document.createElement('div');
      group.className = 'cm-drawer-group';
      group.innerHTML = `
        <div class="cm-drawer-label">Account</div>
        <button class="cm-drawer-item" type="button" data-acct="signup" hidden><span class="cm-item-icon">＋</span><span>Create free account</span><span class="cm-help-arrow">›</span></button>
        <button class="cm-drawer-item" type="button" data-acct="plans"><span class="cm-item-icon">◐</span><span>Plan &amp; usage</span><span class="cm-help-arrow">›</span></button>
        <button class="cm-drawer-item" type="button" data-acct="logout"><span class="cm-item-icon">↩</span><span data-a="logout-label">Sign out</span><span class="cm-help-arrow">›</span></button>`;
      card.after(group);
      group.querySelector('[data-acct="plans"]').addEventListener('click', () => {
        document.getElementById('cmDrawerClose')?.click();
        openPaywall('plans');
      });
      group.querySelector('[data-acct="signup"]').addEventListener('click', toSignup);
      group.querySelector('[data-acct="logout"]').addEventListener('click', async () => {
        await nativeFetch('/api/auth/logout', { method: 'POST' });
        location.href = '/login';
      });
    }
  }

  const PLAN_LABEL = { pro: 'Pro', free: 'Free', guest: 'Guest' };

  function paint() {
    const u = state.usage, user = state.user;
    if (!u || !user) return;
    const signupItem = document.querySelector('[data-acct="signup"]');
    if (signupItem) signupItem.hidden = !user.guest;
    const logoutLabel = document.querySelector('[data-a="logout-label"]');
    if (logoutLabel) logoutLabel.textContent = user.guest ? 'Leave guest session' : 'Sign out';
    const pct = u.limit ? Math.min(100, (u.used / u.limit) * 100) : 0;
    const low = u.remaining <= u.limit * 0.1;

    const meter = document.getElementById('acctMeter');
    if (meter) {
      meter.classList.toggle('is-low', low);
      meter.querySelector('.acct-ring').style.setProperty('--p', pct.toFixed(1));
      meter.querySelector('[data-a="left"]').textContent = `${fmt(u.remaining)} left`;
      meter.querySelector('[data-a="plan"]').textContent = PLAN_LABEL[u.plan] || 'Free';
    }
    const av = document.getElementById('acctAvatar');
    if (av) av.textContent = initials(user);

    const card = document.getElementById('acctCard');
    if (card) {
      const set = (k, v) => { const el = card.querySelector(`[data-a="${k}"]`); if (el) el.textContent = v; };
      set('initials', initials(user));
      set('name', user.name);
      set('email', user.guest ? 'Trying it out · nothing is saved to an account' : user.email);
      set('used', fmt(u.used));
      set('limit', fmt(u.limit));
      const per = card.querySelector('[data-a="limit"]')?.nextSibling;
      if (per) per.textContent = user.guest ? ' on the guest pass' : ' this month';
      const tag = card.querySelector('[data-a="tag"]');
      tag.textContent = PLAN_LABEL[u.plan] || 'Free';
      tag.classList.toggle('pro', u.plan === 'pro');
      card.querySelector('.acct-bar').classList.toggle('is-low', low);
      card.querySelector('.acct-bar > i').style.width = pct.toFixed(1) + '%';
    }
  }
  listeners.push(paint);

  function banner(text) {
    const b = document.createElement('div');
    b.className = 'acct-banner show';
    b.textContent = text;
    document.body.appendChild(b);
    setTimeout(() => b.remove(), 6000);
  }

  async function afterCheckout() {
    const params = new URLSearchParams(location.search);
    if (params.get('billing') !== 'success') return;
    history.replaceState(null, '', location.pathname);
    banner('Payment received. Switching you to Pro…');
    // The webhook usually lands within a few seconds.
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      await refresh();
      if (state.usage?.plan === 'pro') { banner('You’re on Pro now. Enjoy the extra room.'); return; }
    }
    banner('Payment received. Pro will switch on in a minute or two.');
  }

  // ---------- generation credits (image and video tools) ----------
  const CREDIT_PANELS = { 'panel-board': 'storyboard', 'panel-video': 'video' };
  async function paintCredits() {
    let info;
    try { info = await (await nativeFetch('/api/credits')).json(); } catch { return; }
    for (const [id, kind] of Object.entries(CREDIT_PANELS)) {
      const btn = document.querySelector('#' + id + ' .run-btn');
      if (!btn) continue;
      let note = btn.parentElement.querySelector('.cm-credit-note');
      if (!note) {
        note = document.createElement('p');
        note.className = 'cm-credit-note';
        btn.insertAdjacentElement('afterend', note);
      }
      const cost = info?.costs?.[kind];
      if (info?.guest) note.textContent = 'Image and video generation needs a free account (20 free credits).';
      else if (info?.balance == null) note.textContent = cost ? `Uses ${cost} generation credits.` : '';
      else note.textContent = `Uses ${cost} generation credits · you have ${fmt(info.balance)}.`;
      note.innerHTML += ' Requests are screened for prohibited content — see the <a href="/acceptable-use" target="_blank" rel="noopener">Acceptable Use Policy</a>.';
    }
  }
  let creditTimer = null;
  const nativeFetchForCredits = window.fetch;
  window.fetch = async function (input, init) {
    const res = await nativeFetchForCredits(input, init);
    const url = typeof input === 'string' ? input : input?.url || '';
    if (/generate-storyboard|generate-video-previs|billing/.test(url)) {
      clearTimeout(creditTimer); creditTimer = setTimeout(paintCredits, 800);
    }
    return res;
  };

  window.CineMatchAccount = { refresh, openPaywall, get state() { return state; } };

  const start = () => {
    mountChrome();
    paintCredits();
    refresh().then(paint).then(afterCheckout).then(() => {
      const q = new URLSearchParams(location.search);
      if (q.get('upgrade') === '1') { history.replaceState(null, '', location.pathname); openPaywall(); }
    });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
