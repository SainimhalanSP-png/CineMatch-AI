// Result views for every feature, plus the audio player.
//
// The feature panels and the history viewer both draw through render(), so a
// run opened from history looks exactly like it did when it first came back.
(function () {
  'use strict';

  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const md = (text) => {
    const s = String(text || '');
    if (!s) return '';
    return window.marked ? window.marked.parse(s) : `<p>${esc(s).replace(/\n/g, '<br>')}</p>`;
  };
  const list = (items) => (Array.isArray(items) && items.length)
    ? `<ul class="r-list">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`
    : '<p class="r-none">None noted.</p>';

  // Media saved to the library for a run, by kind, in the order it was saved.
  function mediaUrl(item) { return item?.id ? `/api/library/${encodeURIComponent(item.id)}/preview` : ''; }
  function mediaOf(ctx, kind) {
    return (ctx?.media || []).filter((m) => String(m.mimeType || '').startsWith(kind + '/'));
  }

  // ---------------------------------------------------------------- audio player

  function seeded(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 1000) / 1000; };
  }

  function bars(seedText, n = 56) {
    const rnd = seeded(seedText || 'cinematch');
    let out = '';
    let prev = 0.5;
    for (let i = 0; i < n; i++) {
      // smooth-ish envelope so it reads like speech/music rather than noise
      prev = Math.min(1, Math.max(0.12, prev * 0.55 + rnd() * 0.6));
      out += `<i style="--h:${(prev * 100).toFixed(0)}%"></i>`;
    }
    return out;
  }

  const fmtTime = (s) => {
    if (!isFinite(s) || s < 0) return '0:00';
    const m = Math.floor(s / 60);
    return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  };

  // label: small caps line ("Voiceover"), title: what it is, src: url or data: uri
  function player({ src, label = 'Audio', title = '', download = '' } = {}) {
    if (!src) return '';
    const name = download || `${(title || label).replace(/[^a-z0-9]+/gi, '-').toLowerCase() || 'audio'}.${src.includes('audio/mp3') || src.includes('mpeg') ? 'mp3' : 'wav'}`;
    return `
      <div class="cm-player" data-player>
        <button class="cm-player-btn" type="button" aria-label="Play">
          <svg class="i-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>
          <svg class="i-pause" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z"/></svg>
        </button>
        <div class="cm-player-main">
          <div class="cm-player-top">
            <span class="cm-player-label">${esc(label)}</span>
            ${title ? `<span class="cm-player-title">${esc(title)}</span>` : ''}
          </div>
          <div class="cm-player-wave" role="slider" aria-label="Seek" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" tabindex="0">${bars(title + label + src.slice(-40))}</div>
        </div>
        <span class="cm-player-time"><b data-cur>0:00</b> / <span data-dur>0:00</span></span>
        <a class="cm-player-dl" href="${esc(src)}" download="${esc(name)}" title="Download" aria-label="Download">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v10m0 0-4-4m4 4 4-4M5 19h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </a>
        <audio preload="metadata" src="${esc(src)}"></audio>
      </div>`;
  }

  function wirePlayer(el) {
    if (el.__wired) return;
    el.__wired = true;
    const audio = el.querySelector('audio');
    const btn = el.querySelector('.cm-player-btn');
    const wave = el.querySelector('.cm-player-wave');
    const barsEls = wave.querySelectorAll('i');
    const cur = el.querySelector('[data-cur]');
    const dur = el.querySelector('[data-dur]');

    const paint = () => {
      const p = audio.duration ? audio.currentTime / audio.duration : 0;
      const lit = Math.round(p * barsEls.length);
      barsEls.forEach((b, i) => b.classList.toggle('on', i < lit));
      cur.textContent = fmtTime(audio.currentTime);
      wave.setAttribute('aria-valuenow', String(Math.round(p * 100)));
    };
    audio.addEventListener('loadedmetadata', () => { dur.textContent = fmtTime(audio.duration); });
    audio.addEventListener('timeupdate', paint);
    audio.addEventListener('play', () => {
      // one voice at a time
      document.querySelectorAll('.cm-player audio').forEach((a) => { if (a !== audio) a.pause(); });
      el.classList.add('playing'); btn.setAttribute('aria-label', 'Pause');
    });
    audio.addEventListener('pause', () => { el.classList.remove('playing'); btn.setAttribute('aria-label', 'Play'); });
    audio.addEventListener('ended', () => { el.classList.remove('playing'); paint(); });
    audio.addEventListener('error', () => { el.classList.add('broken'); cur.textContent = 'Unavailable'; });
    btn.addEventListener('click', () => { audio.paused ? audio.play().catch(() => {}) : audio.pause(); });

    const seek = (clientX) => {
      const r = wave.getBoundingClientRect();
      const p = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
      if (audio.duration) { audio.currentTime = p * audio.duration; paint(); }
    };
    let dragging = false;
    wave.addEventListener('pointerdown', (e) => { dragging = true; wave.setPointerCapture(e.pointerId); seek(e.clientX); });
    wave.addEventListener('pointermove', (e) => { if (dragging) seek(e.clientX); });
    wave.addEventListener('pointerup', () => { dragging = false; });
    wave.addEventListener('keydown', (e) => {
      if (!audio.duration) return;
      if (e.key === 'ArrowRight') audio.currentTime = Math.min(audio.duration, audio.currentTime + 5);
      if (e.key === 'ArrowLeft') audio.currentTime = Math.max(0, audio.currentTime - 5);
      if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); btn.click(); }
    });
    if (el.dataset.autoplay === '1') audio.play().catch(() => {});
  }

  // Any plain <audio controls> on the page (library cards and the like) gets
  // the same player.
  function upgradeNative(audio) {
    if (audio.closest('.cm-player')) return;
    const src = audio.currentSrc || audio.getAttribute('src') || audio.querySelector('source')?.getAttribute('src');
    if (!src) return;
    const holder = document.createElement('div');
    const card = audio.closest('.cm-library-card, [data-library-id]');
    const title = card?.querySelector('.cm-library-name, .cm-library-title, strong')?.textContent?.trim() || '';
    holder.innerHTML = player({ src, label: 'Audio', title });
    const el = holder.firstElementChild;
    if (audio.autoplay) el.dataset.autoplay = '1';
    audio.replaceWith(el);
    wirePlayer(el);
  }

  function scan(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.matches?.('[data-player]')) wirePlayer(root);
    root.querySelectorAll?.('[data-player]').forEach(wirePlayer);
    if (root.matches?.('audio[controls]')) upgradeNative(root);
    root.querySelectorAll?.('audio[controls]').forEach(upgradeNative);
  }

  const start = () => {
    scan(document.body);
    new MutationObserver((muts) => muts.forEach((m) => m.addedNodes.forEach(scan))).observe(document.body, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();

  // ------------------------------------------------------------------ renderers

  const block = (label, inner, cls = '') => `<section class="r-block ${cls}"><div class="r-label">${esc(label)}</div>${inner}</section>`;
  const quote = (label, text) => text ? `<blockquote class="r-quote"><span class="r-label">${esc(label)}</span>${esc(text)}</blockquote>` : '';
  const stat = (label, value, tone = '') => `<div class="r-stat ${tone}"><span class="r-label">${esc(label)}</span><b>${esc(value)}</b></div>`;
  const pill = (text, tone) => `<span class="r-pill ${tone}">${esc(text)}</span>`;

  function toneOf(level) {
    const l = String(level || '').toLowerCase();
    if (['high', 'critical', 'extreme', 'severe'].includes(l)) return 'bad';
    if (['medium', 'moderate'].includes(l)) return 'warn';
    if (['low', 'minimal', 'none'].includes(l)) return 'good';
    return 'warn';
  }

  async function mermaidInto(el, code) {
    if (!code || !window.mermaid) return;
    const wrap = document.createElement('div');
    wrap.className = 'r-graph';
    el.prepend(wrap);
    try {
      const { svg } = await window.mermaid.render(`rg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, code);
      wrap.innerHTML = svg;
    } catch {
      wrap.remove();
    }
  }

  function report(el, data) {
    const raw = typeof data.report === 'string' ? data.report : '';
    const m = raw.match(/```[Mm]ermaid\s*([\s\S]*?)```/);
    const rest = m ? raw.slice(0, m.index) + raw.slice(m.index + m[0].length) : raw;
    el.innerHTML = `<div class="r-doc markdown-body">${md(rest)}</div>`;
    if (m) mermaidInto(el, m[1].trim());
  }

  function board(el, data, ctx) {
    const img = data.imageBytes ? `data:image/jpeg;base64,${data.imageBytes}` : mediaUrl(mediaOf(ctx, 'image')[0]);
    const voice = data.audioBytes ? `data:audio/wav;base64,${data.audioBytes}` : mediaUrl(mediaOf(ctx, 'audio')[0]);
    el.innerHTML = `
      ${img ? `<figure class="r-frame"><img src="${esc(img)}" alt="Storyboard frame"><figcaption>Concept frame</figcaption></figure>` : '<p class="r-none">The storyboard frame wasn’t kept with this run.</p>'}
      ${voice ? player({ src: voice, label: 'Director’s voiceover', title: 'Trailer read', download: 'storyboard-voiceover.wav' }) : ''}
      ${quote('Cinematography prompt', data.promptUsed)}`;
  }

  function mix(el, data) {
    const d = data.data || {};
    const issues = d.environmentFlag || d.dialogueMatch === false;
    el.innerHTML = `
      <div class="r-rows">
        <div class="r-row"><span>Dialogue match</span><div>${d.dialogueMatch ? pill('Matches script', 'good') : pill('Doesn’t match', 'bad')}${d.dialogueNotes ? `<p>${esc(d.dialogueNotes)}</p>` : ''}</div></div>
        <div class="r-row"><span>Background noise</span><div><p>${esc(d.backgroundNoise || '—')}</p></div></div>
        <div class="r-row"><span>Environment</span><div>${d.environmentFlag ? pill('Flagged', 'bad') : pill('Clean', 'good')}</div></div>
        <div class="r-row"><span>Voice consistency</span><div><p>${esc(d.voiceConsistency || '—')}</p></div></div>
      </div>
      <div class="r-callout ${issues ? (d.environmentFlag ? 'bad' : 'warn') : 'good'}">
        ${issues
          ? `${d.environmentFlag ? 'Background noise doesn’t fit the scene as described.' : ''} ${d.dialogueMatch === false ? 'The delivered line drifts from the script.' : ''}`
          : 'Nothing to fix in this take.'}
      </div>`;
  }

  function sheet(el, data) {
    const d = data.data || {};
    const tone = toneOf(d.riskLevel);
    const pct = { bad: 90, warn: 55, good: 20 }[tone];
    el.innerHTML = `
      <div class="r-gauge ${tone}">
        <div class="r-gauge-top"><span class="r-label">Risk level</span><b>${esc(d.riskLevel || 'Unknown')}</b></div>
        <div class="r-gauge-track"><i style="width:${pct}%"></i></div>
      </div>
      ${d.allocationWarning ? `<div class="r-callout ${tone}">${esc(d.allocationWarning)}</div>` : ''}
      ${d.actionableInsight ? block('What to do', `<p>${esc(d.actionableInsight)}</p>`, 'r-accent') : ''}`;
  }

  function flag(el, data) {
    const risks = Array.isArray(data.risks) ? data.risks : [];
    if (!risks.length) { el.innerHTML = '<div class="r-callout good">No pre-shoot risks found. Clear to shoot.</div>'; return; }
    const order = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
    el.innerHTML = `<ol class="r-risks">${risks.slice().sort((a, b) => (order[String(a.severity).toUpperCase()] ?? 4) - (order[String(b.severity).toUpperCase()] ?? 4)).map((r) => {
      const s = String(r.severity || 'Unknown').toUpperCase();
      const tone = s === 'CRITICAL' || s === 'HIGH' ? 'bad' : s === 'MEDIUM' ? 'warn' : 'info';
      return `<li class="${tone}"><span class="r-sev">${esc(s.toLowerCase())}</span><p>${esc(r.riskDescription || '')}</p></li>`;
    }).join('')}</ol>`;
  }

  function transcribe(el, data) {
    const d = data.data || {};
    const lines = Array.isArray(d.transcripts) ? d.transcripts : [];
    el.innerHTML = `
      ${d.sceneSummary ? block('Scene summary', `<p>${esc(d.sceneSummary)}</p>`) : ''}
      <div class="r-transcript">${lines.length ? lines.map(transcriptLine).join('') : '<p class="r-none">No dialogue found.</p>'}</div>`;
  }

  function transcriptLine(item) {
    return `
      <div class="transcript-item r-line" data-seconds="${Number(item.seconds) || 0}">
        <div class="r-line-meta"><span class="r-tc">${esc(item.timestamp || '')}</span><b>${esc(item.speaker || 'Unknown')}</b><em>${esc(item.tone || 'Neutral')}</em></div>
        ${item.dialogue ? `<p class="r-line-text">“${esc(item.dialogue)}”</p>` : ''}
        ${item.visualContext ? `<p class="r-line-visual"><span>On screen</span>${esc(item.visualContext)}</p>` : ''}
      </div>`;
  }

  function music(el, data, ctx) {
    const input = data.input || ctx?.input || {};
    const src = data.audioBase64 ? `data:audio/mp3;base64,${data.audioBase64}` : mediaUrl(mediaOf(ctx, 'audio')[0]);
    el.innerHTML = `
      ${quote(`Brief${input.genre ? ` · ${input.genre}` : ''}`, input.prompt || data.promptUsed)}
      ${src ? player({ src, label: 'Score', title: input.genre ? `${input.genre} cue` : 'Generated cue', download: 'soundtrack.mp3' }) : '<p class="r-none">The audio wasn’t kept with this run.</p>'}`;
    if (ctx?.autoplay) el.querySelector('[data-player]')?.setAttribute('data-autoplay', '1');
  }

  function podcast(el, data, ctx) {
    const clips = Array.isArray(data.clips) ? data.clips : [];
    const saved = mediaOf(ctx, 'audio');
    const voices = [...new Set(clips.map((c) => c.speaker))];
    el.innerHTML = `<div class="r-podcast">${clips.map((clip, i) => {
      const src = clip.audioBase64 ? `data:audio/wav;base64,${clip.audioBase64}` : mediaUrl(saved[i]);
      const side = voices.indexOf(clip.speaker) % 2 ? 'b' : 'a';
      return `
        <div class="r-turn ${side}">
          <div class="r-turn-who">${esc(clip.speaker || 'Speaker')}</div>
          <p>${esc(clip.text || '')}</p>
          ${src ? player({ src, label: `Line ${i + 1}`, title: clip.speaker || '', download: `podcast-line-${i + 1}.wav` }) : ''}
        </div>`;
    }).join('') || '<p class="r-none">No lines were generated.</p>'}</div>`;
  }

  function risk(el, data) {
    const r = data.riskReport || data.data || {};
    const tone = toneOf(r.riskLevel);
    el.innerHTML = `
      <div class="r-stats">
        ${stat('Risk level', r.riskLevel || '—', tone)}
        ${stat('Insurance tier', r.insuranceTier || '—')}
        ${stat('Stunt coordinator', r.requiresStuntCoordinator ? 'Required' : 'Not needed', r.requiresStuntCoordinator ? 'bad' : 'good')}
      </div>
      <div class="r-cols">
        ${block('Hazards', list(r.hazards))}
        ${block('Permits', list(r.specialPermits))}
      </div>
      ${r.vfxAlternative ? block('Safer VFX alternative', `<p>${esc(r.vfxAlternative)}</p>`, 'r-accent') : ''}`;
  }

  function sentiment(el, data) {
    const r = (data.report && typeof data.report === 'object') ? data.report : {};
    const ok = Boolean(r.deliveryMatchesScript);
    el.innerHTML = `
      <div class="r-stats">
        ${stat('Performance', ok ? 'On script' : 'Off script', ok ? 'good' : 'bad')}
        ${stat('Overall score', r.overallScore != null ? `${r.overallScore} / 100` : '—')}
      </div>
      <div class="r-cols r-cols-2">
        ${block('Tone', `<p>${esc(r.detectedTone || '—')}</p>`)}
        ${block('Pacing & cadence', `<p>${esc(r.pacingAndCadence || '—')}</p>`)}
        ${block('Emotional resonance', `<p>${esc(r.emotionalResonance || '—')}</p>`)}
        ${block('Technical quality', `<p>${esc(r.technicalAudioQuality || '—')}</p>`)}
      </div>
      ${r.directorNotes ? block('Director’s notes', `<p>${esc(r.directorNotes)}</p>`, 'r-accent') : ''}
      ${r.suggestedTakeTwo ? block('For take two', `<p>${esc(r.suggestedTakeTwo)}</p>`, 'r-warn') : ''}`;
  }

  function planSteps(steps) {
    if (!Array.isArray(steps) || !steps.length) return '';
    return `<div class="r-steps">${steps.map((step, i) => {
      const resp = step.dbResponse || step || {};
      const status = String(resp.mcpStatus || step.mcpStatus || '');
      const blocked = status.startsWith('403');
      const records = resp.data;
      return `
        <details class="r-step ${blocked ? 'bad' : ''}">
          <summary><span class="r-step-n">${i + 1}/${steps.length}</span><b>${esc(step.tool || 'query')}</b><span>${esc(step.args?.collection || step.collection || '')}</span><em>${blocked ? 'blocked' : `${resp.recordsFound ?? step.recordsFound ?? 0} records`}</em></summary>
          <div class="r-step-body">
            ${step.args?.searchIntent ? `<p><span class="r-label">Intent</span>${esc(step.args.searchIntent)}</p>` : ''}
            ${status ? `<p><span class="r-label">Status</span>${esc(status)}</p>` : ''}
            ${records ? `<pre>${esc(JSON.stringify(records, null, 2))}</pre>` : ''}
          </div>
        </details>`;
    }).join('')}</div>`;
  }

  function plan(el, data) {
    const steps = data.mcpSteps && data.mcpSteps.length ? data.mcpSteps : (data.mcpLog ? [data.mcpLog] : []);
    const asked = data.input?.prompt;
    el.innerHTML = `
      ${asked ? quote('Question', asked) : ''}
      ${planSteps(steps)}
      ${block('Production plan', `<div class="r-doc markdown-body">${md(data.plan)}</div>`)}`;
  }

  function maps(el, data) {
    const loc = data.topLocation;
    el.innerHTML = `
      ${data.rawMapData || data.toolExecuted ? '<div class="r-callout info">Searched Google Maps for candidate locations.</div>' : ''}
      ${block('Location scout report', `<div class="r-doc markdown-body">${md(data.answer)}</div>`)}
      ${loc ? `<figure class="r-map"><iframe loading="lazy" referrerpolicy="no-referrer-when-downgrade" src="https://maps.google.com/maps?q=${encodeURIComponent(loc)}&z=14&output=embed" title="Map of ${esc(loc)}"></iframe><figcaption>${esc(loc)}</figcaption></figure>` : ''}`;
  }

  function video(el, data, ctx) {
    const src = mediaUrl(mediaOf(ctx, 'video')[0]) || data.videoUrl;
    el.innerHTML = `
      ${src ? `<figure class="r-frame r-video"><video controls ${ctx?.autoplay ? 'autoplay muted' : ''} loop playsinline preload="metadata" src="${esc(src)}"></video><figcaption>Pre-vis clip</figcaption></figure>` : '<p class="r-none">The video wasn’t kept with this run.</p>'}
      ${quote('Prompt sent to the video model', data.promptUsed)}`;
  }

  function live(el, data) {
    const turns = Array.isArray(data.transcript) ? data.transcript : [];
    el.innerHTML = turns.length
      ? `<div class="r-chat">${turns.map((t) => `<div class="r-msg ${t.role === 'user' ? 'me' : 'them'}"><span>${t.role === 'user' ? 'You' : 'Assistant'}</span><p>${esc(t.text)}</p></div>`).join('')}</div>`
      : '<p class="r-none">Nothing was said in this session.</p>';
  }

  const RENDER = {
    scene: report, take: report, roll: report, cast: report, map: report, lens: report,
    board, mix, sheet, flag, transcribe, music, podcast, risk, sentiment, plan, maps, video, live
  };

  function render(tab, el, data, ctx = {}) {
    if (!el) return;
    const fn = RENDER[tab];
    data = data || {};
    if (fn) fn(el, data, ctx);
    else if (data.report || data.plan || data.answer) report(el, { report: data.report || data.plan || data.answer });
    else el.innerHTML = `<pre class="r-raw">${esc(JSON.stringify(data, null, 2))}</pre>`;
    el.classList.add('r-root');
  }

  window.CineMatchResults = { render, player, transcriptLine, esc };
})();
