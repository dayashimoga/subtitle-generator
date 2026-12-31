(() => {
  'use strict';

  const $ = s => document.querySelector(s);
  const STORAGE_KEY = 'qu_subtitle_cues_v2';

  let cues = [];
  let mediaEl = null;
  let audioBuffer = null;
  let durationMs = 15000;
  let zoom = 1;
  let activeCueId = null;
  let recording = false;
  let recognition = null;
  let rafId = null;
  let whisperWorker = null;
  let lastAudioFile = null;
  let toastTimer = null;

  // --- Shared Toast & Clipboard ---
  function showToast(msg, type = 'info') {
    const el = $('#quToast');
    if (!el) return;
    el.textContent = msg;
    el.className = `qu-toast show ${type}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2000);
  }

  // --- Time Helpers ---
  function formatSRT(ms) {
    const t = Math.max(0, Math.round(ms));
    const h = Math.floor(t / 3600000);
    const m = Math.floor((t % 3600000) / 60000);
    const s = Math.floor((t % 60000) / 1000);
    const r = t % 1000;
    return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')},${String(r).padStart(3,'0')}`;
  }
  function formatVTT(ms) { return formatSRT(ms).replace(',', '.'); }
  function formatShort(ms) {
    const t = Math.max(0, Math.round(ms));
    const m = Math.floor(t / 60000);
    const s = Math.floor((t % 60000) / 1000);
    const r = t % 1000;
    return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}.${String(r).padStart(3,'0')}`;
  }
  function formatASS(ms) {
    const t = Math.max(0, Math.round(ms));
    const h = Math.floor(t / 3600000);
    const m = Math.floor((t % 3600000) / 60000);
    const s = Math.floor((t % 60000) / 1000);
    const cs = Math.floor((t % 1000) / 10);
    return `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}.${String(cs).padStart(2,'0')}`;
  }
  function parseTimecode(str) {
    const m = str.trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/);
    if (!m) return 0;
    return (+m[1]) * 3600000 + (+m[2]) * 60000 + (+m[3]) * 1000 + (+m[4].padEnd(3, '0').slice(0, 3));
  }

  // --- CPS / CPL Validator ---
  function calcMetrics(cue) {
    const durSec = Math.max(0.1, (cue.endMs - cue.startMs) / 1000);
    const chars = cue.text.replace(/\s+/g, '').length;
    const cps = chars / durSec;
    const maxCpl = Math.max(0, ...cue.text.split('\n').map(l => l.length));
    const cpsLevel = cps > 20 ? 'danger' : cps > 17 ? 'warn' : 'ok';
    const cplLevel = maxCpl > 42 ? 'danger' : maxCpl > 37 ? 'warn' : 'ok';
    const level = (cpsLevel === 'danger' || cplLevel === 'danger') ? 'danger' : (cpsLevel === 'warn' || cplLevel === 'warn') ? 'warn' : 'ok';
    return { cps, maxCpl, cpsLevel, cplLevel, level };
  }

  function saveCues() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(cues)); } catch {}
  }

  function loadCues() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) cues = parsed;
      }
    } catch {}
  }

  function nextId() {
    return cues.reduce((m, c) => Math.max(m, c.id || 0), 0) + 1;
  }

  function sortAndReindex() {
    cues.sort((a, b) => a.startMs - b.startMs);
    cues.forEach((c, i) => c.id = i + 1);
    const lastEnd = cues.length ? Math.max(...cues.map(c => c.endMs)) : 0;
    if (lastEnd > durationMs && !mediaEl) durationMs = lastEnd + 2000;
  }

  // --- Render Stats & Cue List ---
  function renderStats() {
    const el = $('#subStats');
    if (!el) return;
    const words = cues.reduce((sum, c) => sum + c.text.trim().split(/\s+/).filter(Boolean).length, 0);
    const flagged = cues.filter(c => calcMetrics(c).level !== 'ok').length;
    const totalDur = cues.length ? (Math.max(...cues.map(c => c.endMs)) / 1000).toFixed(1) : '0.0';
    el.innerHTML = `
      <span class="stat-pill">${cues.length} Cues</span>
      <span class="stat-pill">${words} Words</span>
      <span class="stat-pill">${totalDur}s Span</span>
      <span class="stat-pill ${flagged > 0 ? 'warn' : ''}">${flagged} Flagged (CPS/CPL)</span>
    `;
  }

  function renderCueList() {
    sortAndReindex();
    saveCues();
    renderStats();
    const list = $('#cueList');
    if (!cues.length) {
      list.innerHTML = '<div class="empty-cues">No subtitles yet. Record with your mic, drop a media/SRT file, or click <strong>Load Sample</strong>.</div>';
      renderTimelineCues();
      return;
    }

    list.innerHTML = cues.map((c, idx) => {
      const m = calcMetrics(c);
      const cls = `cue-row ${c.id === activeCueId ? 'active' : ''} ${m.level !== 'ok' ? 'flag-' + m.level : ''}`;
      return `
        <div class="${cls}" data-idx="${idx}" data-id="${c.id}">
          <div class="cue-meta">
            <div class="cue-times">
              <strong style="color:#c4b5fd">#${c.id}</strong>
              <button class="btn btn-sm" data-action="jump" data-idx="${idx}" title="Jump to cue" style="padding:2px 7px;font-family:var(--font-mono);font-size:0.72rem;">${formatSRT(c.startMs)} → ${formatSRT(c.endMs)}</button>
            </div>
            <div class="cue-badges">
              <span class="badge ${m.cpsLevel}" title="Characters per second (limit 20)">${m.cps.toFixed(1)} CPS</span>
              <span class="badge ${m.cplLevel}" title="Max characters per line (limit 42)">${m.maxCpl} CPL</span>
              <button class="btn btn-sm" data-action="split" data-idx="${idx}" title="Split cue"><svg class="icon icon-sm"><use href="#i-scissors"/></svg></button>
              <button class="btn btn-sm" data-action="merge" data-idx="${idx}" title="Merge with next" ${idx >= cues.length - 1 ? 'disabled' : ''}><svg class="icon icon-sm"><use href="#i-link"/></svg></button>
              <button class="btn btn-sm btn-danger" data-action="delete" data-idx="${idx}" title="Delete cue"><svg class="icon icon-sm"><use href="#i-trash"/></svg></button>
            </div>
          </div>
          <textarea class="cue-text" data-idx="${idx}" rows="${Math.max(1, c.text.split('\n').length)}">${c.text.replace(/</g, '&lt;')}</textarea>
        </div>
      `;
    }).join('');

    list.querySelectorAll('.cue-text').forEach(ta => {
      ta.addEventListener('input', () => {
        const i = +ta.dataset.idx;
        if (cues[i]) {
          cues[i].text = ta.value;
          saveCues();
          const m = calcMetrics(cues[i]);
          const row = ta.closest('.cue-row');
          const badges = row.querySelectorAll('.badge');
          if (badges[0]) { badges[0].textContent = `${m.cps.toFixed(1)} CPS`; badges[0].className = `badge ${m.cpsLevel}`; }
          if (badges[1]) { badges[1].textContent = `${m.maxCpl} CPL`; badges[1].className = `badge ${m.cplLevel}`; }
          row.className = `cue-row ${cues[i].id === activeCueId ? 'active' : ''} ${m.level !== 'ok' ? 'flag-' + m.level : ''}`;
          renderStats();
          renderTimelineCues();
        }
      });
    });

    list.querySelectorAll('button[data-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const i = +btn.dataset.idx;
        const action = btn.dataset.action;
        if (action === 'jump') {
          if (mediaEl) { mediaEl.currentTime = cues[i].startMs / 1000; updatePlayhead(); }
          activeCueId = cues[i].id;
          highlightActiveCue();
        } else if (action === 'delete') {
          cues.splice(i, 1);
          renderCueList();
          showToast('Cue removed', 'info');
        } else if (action === 'merge' && i < cues.length - 1) {
          cues[i].text = `${cues[i].text.trim()}\n${cues[i + 1].text.trim()}`;
          cues[i].endMs = cues[i + 1].endMs;
          cues.splice(i + 1, 1);
          renderCueList();
          showToast('Merged cues', 'success');
        } else if (action === 'split') {
          splitCue(i, mediaEl ? mediaEl.currentTime * 1000 : null);
        }
      });
    });

    renderTimelineCues();
  }

  function splitCue(idx, atMs) {
    const c = cues[idx];
    if (!c) return;
    const minDur = 250;
    let splitMs = (atMs && atMs > c.startMs + minDur && atMs < c.endMs - minDur)
      ? Math.round(atMs)
      : Math.round((c.startMs + c.endMs) / 2);
    const ratio = (splitMs - c.startMs) / Math.max(1, c.endMs - c.startMs);
    const words = c.text.trim().split(/\s+/);
    const cutWord = Math.max(1, Math.min(words.length - 1, Math.round(words.length * ratio)));
    const firstText = words.length > 1 ? words.slice(0, cutWord).join(' ') : c.text;
    const secondText = words.length > 1 ? words.slice(cutWord).join(' ') : c.text;
    const secondCue = { id: nextId(), startMs: splitMs, endMs: c.endMs, text: secondText };
    c.endMs = splitMs;
    c.text = firstText;
    cues.splice(idx + 1, 0, secondCue);
    renderCueList();
    showToast('Split cue into 2', 'success');
  }

  // --- Waveform Canvas & Draggable Timeline ---
  function drawWaveform() {
    const canvas = $('#waveformCanvas');
    const inner = $('#timelineInner');
    const scroll = $('#timelineScroll');
    if (!canvas || !inner || !scroll) return;
    const baseW = Math.max(600, scroll.clientWidth || 800);
    const w = Math.round(baseW * zoom);
    const h = 130;
    inner.style.width = `${w}px`;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;

    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    // Subtle time grid
    const secStep = Math.max(1, Math.round(durationMs / 1000 / (12 * zoom)));
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.fillStyle = 'rgba(148,163,184,0.65)';
    ctx.font = '10px JetBrains Mono, monospace';
    for (let s = 0; s <= durationMs / 1000; s += secStep) {
      const x = (s * 1000 / Math.max(1, durationMs)) * w;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      ctx.fillText(`${s}s`, x + 3, 11);
    }

    // Center line
    ctx.strokeStyle = 'rgba(139,92,246,0.22)';
    ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();

    if (audioBuffer) {
      const data = audioBuffer.getChannelData(0);
      const step = Math.max(1, Math.floor(data.length / w));
      ctx.fillStyle = 'rgba(139, 92, 246, 0.55)';
      for (let i = 0; i < w; i++) {
        let min = 1.0, max = -1.0;
        const offset = i * step;
        for (let j = 0; j < step && offset + j < data.length; j++) {
          const val = data[offset + j];
          if (val < min) min = val;
          if (val > max) max = val;
        }
        const yTop = ((1 - max) / 2) * (h - 24) + 12;
        const barH = Math.max(2, ((max - min) / 2) * (h - 24));
        ctx.fillRect(i, yTop, 1.2, barH);
      }
    } else {
      ctx.fillStyle = 'rgba(148,163,184,0.35)';
      ctx.font = '12px Inter, sans-serif';
      ctx.fillText('Synthetic timeline — load audio/video to render waveform peaks', 16, h / 2 + 4);
    }
    renderTimelineCues();
    updatePlayhead();
  }

  function renderTimelineCues() {
    const track = $('#cueTrack');
    const inner = $('#timelineInner');
    if (!track || !inner) return;
    const w = inner.clientWidth || 800;
    const total = Math.max(1000, durationMs);
    track.innerHTML = '';

    cues.forEach((c, idx) => {
      const left = Math.max(0, (c.startMs / total) * w);
      const width = Math.max(18, ((c.endMs - c.startMs) / total) * w);
      const m = calcMetrics(c);
      const block = document.createElement('div');
      block.className = `cue-block ${c.id === activeCueId ? 'active' : ''} ${m.level === 'warn' ? 'warn' : m.level === 'danger' ? 'danger' : ''}`;
      block.style.left = `${left}px`;
      block.style.width = `${width}px`;
      block.title = `#${c.id}: ${c.text}`;
      block.textContent = `#${c.id} ${c.text.replace(/\n/g, ' ')}`;

      const hLeft = document.createElement('div');
      hLeft.className = 'cue-handle left';
      const hRight = document.createElement('div');
      hRight.className = 'cue-handle right';
      block.appendChild(hLeft);
      block.appendChild(hRight);

      // Drag edges
      const startDrag = (edge, ev) => {
        ev.stopPropagation();
        const startX = ev.clientX;
        const origStart = c.startMs;
        const origEnd = c.endMs;
        const onMove = me => {
          const dx = me.clientX - startX;
          const dMs = (dx / w) * total;
          if (edge === 'left') {
            c.startMs = Math.max(0, Math.min(origEnd - 200, Math.round(origStart + dMs)));
          } else {
            c.endMs = Math.max(origStart + 200, Math.min(total, Math.round(origEnd + dMs)));
          }
          block.style.left = `${(c.startMs / total) * w}px`;
          block.style.width = `${Math.max(18, ((c.endMs - c.startMs) / total) * w)}px`;
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          renderCueList();
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      };
      hLeft.addEventListener('pointerdown', e => startDrag('left', e));
      hRight.addEventListener('pointerdown', e => startDrag('right', e));

      block.addEventListener('click', () => {
        if (mediaEl) { mediaEl.currentTime = c.startMs / 1000; updatePlayhead(); }
        activeCueId = c.id;
        highlightActiveCue();
      });

      track.appendChild(block);
    });
  }

  function highlightActiveCue() {
    document.querySelectorAll('.cue-row').forEach(r => r.classList.toggle('active', +r.dataset.id === activeCueId));
    document.querySelectorAll('.cue-block').forEach((b, i) => b.classList.toggle('active', cues[i] && cues[i].id === activeCueId));
  }

  function updatePlayhead() {
    const ph = $('#playhead');
    const tc = $('#timecodeReadout');
    const ov = $('#captionOverlay');
    const inner = $('#timelineInner');
    if (!ph || !inner) return;
    const nowMs = mediaEl ? mediaEl.currentTime * 1000 : 0;
    const w = inner.clientWidth || 800;
    const x = Math.min(w, (nowMs / Math.max(1000, durationMs)) * w);
    ph.style.left = `${x}px`;
    if (tc) tc.textContent = `${formatShort(nowMs)} / ${formatShort(durationMs)}`;
    const active = cues.find(c => nowMs >= c.startMs && nowMs <= c.endMs);
    if (ov) ov.textContent = active ? active.text : '';
    if (active && active.id !== activeCueId) {
      activeCueId = active.id;
      highlightActiveCue();
    }
  }

  function startSyncLoop() {
    cancelAnimationFrame(rafId);
    const loop = () => {
      updatePlayhead();
      if (mediaEl && !mediaEl.paused) rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
  }

  // Click waveform to seek
  $('#timelineScroll').addEventListener('click', e => {
    if (e.target.closest('.cue-block')) return;
    const rect = $('#timelineInner').getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const targetMs = ratio * durationMs;
    if (mediaEl) mediaEl.currentTime = targetMs / 1000;
    updatePlayhead();
  });

  // --- Media Loading & Decoding ---
  function activateStage(label) {
    $('#dropZone').style.display = 'none';
    $('#mediaStage').classList.add('active');
    if (label) $('#mediaNameBadge').textContent = label;
    drawWaveform();
  }

  async function decodeAudioForWaveform(arrayBuffer) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      audioBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
      durationMs = Math.max(durationMs, Math.round(audioBuffer.duration * 1000));
      ctx.close();
      drawWaveform();
    } catch (err) {
      audioBuffer = null;
      drawWaveform();
    }
  }

  async function handleFile(file) {
    if (!file) return;
    const name = file.name.toLowerCase();
    if (name.endsWith('.srt') || name.endsWith('.vtt')) {
      const text = await file.text();
      cues = parseSubtitleText(text);
      if (cues.length) durationMs = Math.max(durationMs, cues[cues.length - 1].endMs + 1500);
      activateStage(file.name);
      renderCueList();
      showToast(`Imported ${cues.length} cues`, 'success');
      return;
    }
    if (file.type.startsWith('video/') || file.type.startsWith('audio/') || /\.(mp4|webm|mp3|wav|m4a|ogg)$/.test(name)) {
      lastAudioFile = file;
      const url = URL.createObjectURL(file);
      const wrap = $('#playerWrap');
      const overlay = $('#captionOverlay');
      wrap.innerHTML = '';
      mediaEl = document.createElement(file.type.startsWith('video/') ? 'video' : 'audio');
      mediaEl.src = url;
      mediaEl.controls = true;
      mediaEl.preload = 'metadata';
      mediaEl.addEventListener('loadedmetadata', () => {
        if (Number.isFinite(mediaEl.duration)) durationMs = Math.max(1000, Math.round(mediaEl.duration * 1000));
        drawWaveform();
      });
      mediaEl.addEventListener('play', startSyncLoop);
      mediaEl.addEventListener('seeked', updatePlayhead);
      mediaEl.addEventListener('timeupdate', updatePlayhead);
      wrap.appendChild(mediaEl);
      wrap.appendChild(overlay);
      activateStage(file.name);
      const buf = await file.arrayBuffer();
      await decodeAudioForWaveform(buf);
      showToast(`Loaded ${file.name}`, 'success');
    } else {
      showToast('Unsupported file format', 'error');
    }
  }

  function parseSubtitleText(raw) {
    const cleaned = raw.replace(/\r/g, '').replace(/^WEBVTT.*?\n\n/, '');
    const blocks = cleaned.trim().split(/\n{2,}/);
    const out = [];
    blocks.forEach((b, i) => {
      const lines = b.split('\n').filter(Boolean);
      const timeLineIdx = lines.findIndex(l => l.includes('-->'));
      if (timeLineIdx === -1) return;
      const [s, e] = lines[timeLineIdx].split('-->');
      const text = lines.slice(timeLineIdx + 1).join('\n').trim();
      if (text) out.push({ id: i + 1, startMs: parseTimecode(s), endMs: Math.max(parseTimecode(s) + 300, parseTimecode(e)), text });
    });
    return out;
  }

  // --- Sample Project ---
  function loadSample() {
    durationMs = 16000;
    // Generate synthetic gentle waveform in-memory (no network!)
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      const sr = ctx.sampleRate;
      audioBuffer = ctx.createBuffer(1, sr * 16, sr);
      const ch = audioBuffer.getChannelData(0);
      for (let i = 0; i < ch.length; i++) {
        const t = i / sr;
        const env = (Math.sin(t * 2.2) > 0.05 ? 0.55 : 0.12) * (0.6 + 0.4 * Math.sin(t * 9.5));
        ch[i] = Math.sin(t * 440) * env * 0.4 + (Math.random() - 0.5) * env * 0.25;
      }
      ctx.close();
    } catch {}
    cues = [
      { id: 1, startMs: 400, endMs: 3600, text: 'Welcome to AI Subtitle Generator\ninside QuickUtils.' },
      { id: 2, startMs: 4000, endMs: 7400, text: 'Drag the left or right handles\non any cue to adjust timing.' },
      { id: 3, startMs: 7900, endMs: 11200, text: 'This sample intentionally triggers a very fast reading speed warning badge so you can test CPS validation!' },
      { id: 4, startMs: 11600, endMs: 15200, text: 'Export cleanly as SRT, VTT, ASS,\nJSON, or plain text anytime.' }
    ];
    activateStage('sample-demo.wav');
    renderCueList();
    showToast('Sample project loaded', 'success');
  }

  // --- Offline Whisper Web Worker ---
  function runWhisperTranscription() {
    if (!lastAudioFile && !audioBuffer) {
      showToast('Load an audio or video file first', 'error');
      return;
    }
    const prog = $('#whisperProgress');
    const status = $('#whisperStatus');
    const fill = $('#whisperFill');
    const pct = $('#whisperPct');
    prog.classList.add('active');
    status.textContent = 'Initializing Transformers.js Web Worker (Xenova/whisper-tiny.en)...';
    fill.style.width = '5%';
    pct.textContent = '5%';

    const workerCode = `
      self.onmessage = async (e) => {
        try {
          self.postMessage({ type: 'status', text: 'Loading @xenova/transformers runtime...' });
          const { pipeline } = await import('https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2');
          const transcriber = await pipeline('automatic-speech-recognition', 'Xenova/whisper-tiny.en', {
            progress_callback: (p) => {
              if (p.progress != null) self.postMessage({ type: 'progress', progress: p.progress, status: p.status || 'Downloading model...' });
            }
          });
          self.postMessage({ type: 'status', text: 'Transcribing audio locally...' });
          const out = await transcriber(e.data.audio, { return_timestamps: true, chunk_length_s: 30, stride_length_s: 5 });
          self.postMessage({ type: 'done', result: out });
        } catch (err) {
          self.postMessage({ type: 'error', message: err.message || String(err) });
        }
      };
    `;
    try {
      if (whisperWorker) whisperWorker.terminate();
      whisperWorker = new Worker(URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' })), { type: 'module' });
      whisperWorker.onmessage = ({ data }) => {
        if (data.type === 'progress') {
          const p = Math.min(99, Math.round(data.progress));
          fill.style.width = `${p}%`;
          pct.textContent = `${p}%`;
          status.textContent = data.status;
        } else if (data.type === 'status') {
          status.textContent = data.text;
        } else if (data.type === 'done') {
          fill.style.width = '100%';
          pct.textContent = '100%';
          status.textContent = 'Transcription complete!';
          const chunks = data.result.chunks || [];
          if (chunks.length) {
            cues = chunks.map((ch, i) => ({
              id: i + 1,
              startMs: Math.round((ch.timestamp[0] || 0) * 1000),
              endMs: Math.round(((ch.timestamp[1] != null ? ch.timestamp[1] : (ch.timestamp[0] || 0) + 3)) * 1000),
              text: (ch.text || '').trim()
            })).filter(c => c.text);
          } else if (data.result.text) {
            cues = [{ id: 1, startMs: 0, endMs: Math.max(3000, durationMs), text: data.result.text.trim() }];
          }
          renderCueList();
          showToast(`Transcribed ${cues.length} cues`, 'success');
        } else if (data.type === 'error') {
          status.textContent = `Worker error: ${data.message}`;
          showToast('Offline transcription failed', 'error');
        }
      };
      // Downsample audio to Float32Array 16kHz mono for Whisper
      const sendAudio = async () => {
        if (!audioBuffer) {
          showToast('Decode audio first before transcribing', 'error');
          return;
        }
        const targetSr = 16000;
        const off = new OfflineAudioContext(1, Math.ceil(audioBuffer.duration * targetSr), targetSr);
        const src = off.createBufferSource();
        src.buffer = audioBuffer;
        src.connect(off.destination);
        src.start(0);
        const resampled = await off.startRendering();
        const floatData = resampled.getChannelData(0);
        whisperWorker.postMessage({ audio: floatData }, [floatData.buffer]);
      };
      sendAudio();
    } catch (err) {
      status.textContent = `Failed to start worker: ${err.message}`;
      showToast('Could not start Web Worker', 'error');
    }
  }

  // --- Live Web Speech API Recording ---
  function toggleRecording() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { showToast('Web Speech API not supported in this browser', 'error'); return; }
    if (recording) {
      recording = false;
      recognition && recognition.stop();
      $('#recordBtn').classList.remove('recording');
      $('#recordBtnLabel').textContent = 'Start Recording';
      $('#interimText').textContent = '';
      showToast('Recording stopped', 'info');
      return;
    }
    recognition = new SR();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = $('#langRec').value;
    const sessionStart = Date.now();
    let segStart = 0;
    recognition.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        const txt = res[0].transcript.trim();
        if (res.isFinal && txt) {
          const endMs = Math.max(segStart + 500, Date.now() - sessionStart);
          cues.push({ id: nextId(), startMs: segStart, endMs, text: txt });
          segStart = endMs + 80;
          activateStage('Live Mic Capture');
          renderCueList();
        } else {
          interim += txt + ' ';
        }
      }
      $('#interimText').textContent = interim;
    };
    recognition.onerror = () => showToast('Mic recognition error', 'error');
    recognition.onend = () => { if (recording) try { recognition.start(); } catch {} };
    recognition.start();
    recording = true;
    $('#recordBtn').classList.add('recording');
    $('#recordBtnLabel').textContent = 'Stop Recording';
    showToast('Listening... speak into your mic', 'success');
  }

  // --- Exporters ---
  function download(name, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; a.click();
    URL.revokeObjectURL(url);
    showToast(`Exported ${name}`, 'success');
  }
  function exportSRT() {
    if (!cues.length) return showToast('Nothing to export', 'error');
    const out = cues.map(c => `${c.id}\n${formatSRT(c.startMs)} --> ${formatSRT(c.endMs)}\n${c.text}\n`).join('\n');
    download('subtitles.srt', out, 'text/plain;charset=utf-8');
  }
  function exportVTT() {
    if (!cues.length) return showToast('Nothing to export', 'error');
    const out = 'WEBVTT\n\n' + cues.map(c => `${c.id}\n${formatVTT(c.startMs)} --> ${formatVTT(c.endMs)}\n${c.text}\n`).join('\n');
    download('subtitles.vtt', out, 'text/vtt;charset=utf-8');
  }
  function exportASS() {
    if (!cues.length) return showToast('Nothing to export', 'error');
    const header = `[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, BackColour, Bold, Alignment, MarginV\nStyle: Default,Inter,52,&H00FFFFFF,&H80000000,1,2,40\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
    const body = cues.map(c => `Dialogue: 0,${formatASS(c.startMs)},${formatASS(c.endMs)},Default,,0,0,0,,${c.text.replace(/\n/g, '\\N')}`).join('\n');
    download('subtitles.ass', header + body, 'text/plain;charset=utf-8');
  }
  function exportJSON() {
    if (!cues.length) return showToast('Nothing to export', 'error');
    download('subtitles.json', JSON.stringify(cues, null, 2), 'application/json');
  }
  function exportTXT() {
    if (!cues.length) return showToast('Nothing to export', 'error');
    download('subtitles.txt', cues.map(c => c.text).join('\n'), 'text/plain;charset=utf-8');
  }

  // --- Wire Events ---
  $('#recordBtn').addEventListener('click', toggleRecording);
  $('#mediaUpload').addEventListener('change', e => handleFile(e.target.files[0]));
  $('#dropBrowseBtn').addEventListener('click', () => $('#mediaUpload').click());
  $('#dropSampleBtn').addEventListener('click', loadSample);
  $('#loadSampleBtn').addEventListener('click', loadSample);
  $('#whisperBtn').addEventListener('click', runWhisperTranscription);
  $('#clearBtn').addEventListener('click', () => { cues = []; renderCueList(); showToast('Cleared all cues', 'info'); });

  const dz = $('#dropZone');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('dragover'); }));
  dz.addEventListener('drop', e => handleFile(e.dataTransfer.files[0]));

  $('#zoomRange').addEventListener('input', e => {
    zoom = parseFloat(e.target.value);
    $('#zoomLabel').textContent = `${zoom.toFixed(1)}x`;
    drawWaveform();
  });

  $('#addCueBtn').addEventListener('click', () => {
    const startMs = mediaEl ? Math.round(mediaEl.currentTime * 1000) : (cues.length ? cues[cues.length - 1].endMs + 200 : 0);
    cues.push({ id: nextId(), startMs, endMs: startMs + 2500, text: 'New subtitle line' });
    activateStage($('#mediaNameBadge').textContent);
    renderCueList();
  });
  $('#addAtPlayheadBtn').addEventListener('click', () => $('#addCueBtn').click());

  $('#splitActiveBtn').addEventListener('click', () => {
    const nowMs = mediaEl ? mediaEl.currentTime * 1000 : 0;
    const idx = cues.findIndex(c => nowMs >= c.startMs && nowMs <= c.endMs);
    if (idx === -1) return showToast('Move playhead inside a cue first', 'error');
    splitCue(idx, nowMs);
  });

  $('#applyShiftBtn').addEventListener('click', () => {
    const off = parseInt($('#shiftInput').value, 10) || 0;
    if (!cues.length) return showToast('No cues to shift', 'error');
    cues.forEach(c => { c.startMs = Math.max(0, c.startMs + off); c.endMs = Math.max(c.startMs + 200, c.endMs + off); });
    renderCueList();
    showToast(`Shifted all cues by ${off >= 0 ? '+' : ''}${off}ms`, 'success');
  });

  $('#replaceAllBtn').addEventListener('click', () => {
    const findStr = $('#findInput').value;
    const repStr = $('#replaceInput').value;
    if (!findStr) return showToast('Enter text or regex to find', 'error');
    let rx;
    try { rx = new RegExp(findStr, 'gi'); } catch { return showToast('Invalid regex pattern', 'error'); }
    let count = 0;
    cues.forEach(c => {
      c.text = c.text.replace(rx, () => { count++; return repStr; });
    });
    renderCueList();
    showToast(`Replaced ${count} match${count === 1 ? '' : 'es'}`, 'success');
  });

  $('#exportSRTBtn').addEventListener('click', exportSRT);
  $('#exportVTTBtn').addEventListener('click', exportVTT);
  $('#exportASSBtn').addEventListener('click', exportASS);
  $('#exportJSONBtn').addEventListener('click', exportJSON);
  $('#exportTXTBtn').addEventListener('click', exportTXT);

  // Switcher & Help Modal
  $('#switcherBtn').addEventListener('click', e => { e.stopPropagation(); $('#switcherMenu').classList.toggle('open'); });
  document.addEventListener('click', () => $('#switcherMenu').classList.remove('open'));
  $('#helpBtn').addEventListener('click', () => $('#helpModal').classList.add('open'));
  $('#closeHelpBtn').addEventListener('click', () => $('#helpModal').classList.remove('open'));
  $('#helpModal').addEventListener('click', e => { if (e.target.id === 'helpModal') $('#helpModal').classList.remove('open'); });

  // Keyboard shortcuts
  document.addEventListener('keydown', e => {
    if (e.ctrlKey && e.key.toLowerCase() === 'r') { e.preventDefault(); toggleRecording(); }
    if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); exportSRT(); }
    if (e.code === 'Space' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && mediaEl) {
      e.preventDefault();
      mediaEl.paused ? mediaEl.play() : mediaEl.pause();
    }
  });

  window.addEventListener('resize', () => { if ($('#mediaStage').classList.contains('active')) drawWaveform(); });

  loadCues();
  if (cues.length) activateStage('Restored Draft');
  renderCueList();
})();
