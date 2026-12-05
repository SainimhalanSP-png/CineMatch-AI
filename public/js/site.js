// Contact form on the public site.
(function () {
  const form = document.getElementById('contactForm');
  if (!form) return;
  const status = document.getElementById('cfStatus');
  const say = (text, kind) => { status.textContent = text; status.className = 'form-status ' + (kind || ''); };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    if (!form.email.checkValidity()) return say('Please enter a valid email address.', 'bad');
    if ((data.message || '').trim().length < 5) return say('Please write a short message.', 'bad');
    const btn = form.querySelector('button');
    btn.disabled = true;
    say('Sending…');
    try {
      const r = await fetch('/api/contact', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.success) throw new Error(j.error || 'Could not send your message.');
      form.reset();
      say('Thanks — your message has been sent. We’ll reply by email.', 'ok');
    } catch (err) {
      say(err.message, 'bad');
    } finally {
      btn.disabled = false;
    }
  });
})();
