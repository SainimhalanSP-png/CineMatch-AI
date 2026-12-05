(function () {
  const $ = (id) => document.getElementById(id);
  const form = $('form'), msg = $('msg'), go = $('go');
  let mode = location.pathname === '/signup' ? 'up' : 'in';

  const copy = {
    in: { h: 'Welcome back.', s: 'Pick up where the last shoot day left off.', b: 'Sign in', ac: 'current-password' },
    up: { h: 'Start a production.', s: 'One account for every agent, your library and your history.', b: 'Create account', ac: 'new-password' }
  };

  function setMode(next) {
    mode = next;
    const c = copy[mode];
    $('tabIn').setAttribute('aria-selected', String(mode === 'in'));
    $('tabUp').setAttribute('aria-selected', String(mode === 'up'));
    $('heading').textContent = c.h;
    $('subhead').textContent = c.s;
    go.textContent = c.b;
    $('nameField').hidden = mode !== 'up';
    $('pwHint').hidden = mode !== 'up';
    $('password').setAttribute('autocomplete', c.ac);
    document.title = (mode === 'up' ? 'Create account' : 'Sign in') + ' — CineMatch';
    history.replaceState(null, '', (mode === 'up' ? '/signup' : '/login') + location.search);
    msg.classList.remove('show');
  }

  $('tabIn').addEventListener('click', () => setMode('in'));
  $('tabUp').addEventListener('click', () => setMode('up'));
  $('peek').addEventListener('click', () => {
    const p = $('password');
    const show = p.type === 'password';
    p.type = show ? 'text' : 'password';
    $('peek').textContent = show ? 'Hide' : 'Show';
  });

  function fail(text) {
    msg.textContent = text;
    msg.classList.add('show');
  }

  function nextUrl() {
    const n = new URLSearchParams(location.search).get('next') || '/';
    // only ever bounce back into this site
    return n.startsWith('/') && !n.startsWith('//') ? n : '/';
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    msg.classList.remove('show');
    const email = $('email').value.trim();
    const password = $('password').value;
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Enter the email you use for CineMatch.');
    if (mode === 'up' && password.length < 8) return fail('Use at least 8 characters for your password.');
    if (!password) return fail('Enter your password.');

    go.disabled = true;
    const label = go.textContent;
    go.textContent = mode === 'up' ? 'Setting things up…' : 'Signing in…';
    try {
      const r = await fetch(mode === 'up' ? '/api/auth/signup' : '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, name: $('name').value.trim() })
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'That didn’t work. Try again?');
      location.replace(nextUrl());
    } catch (err) {
      fail(err.message);
      go.disabled = false;
      go.textContent = label;
    }
  });

  $('guestGo').addEventListener('click', async () => {
    const btn = $('guestGo');
    const label = btn.innerHTML;
    msg.classList.remove('show');
    btn.disabled = true;
    btn.textContent = 'Opening the studio…';
    try {
      const r = await fetch('/api/auth/guest', { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'Couldn’t start a guest session. Try again?');
      location.replace(nextUrl());
    } catch (err) {
      fail(err.message);
      btn.disabled = false;
      btn.innerHTML = label;
    }
  });

  setMode(mode);
})();
