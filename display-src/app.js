    // =========================================================
    // Joshua Smart Display: live data from Joshua's brain on the Portal Go
    // =========================================================
    const $ = (id) => document.getElementById(id);
    const store = {
      get(k, d) { try { const v = localStorage.getItem('jsd-' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
      set(k, v) { try { localStorage.setItem('jsd-' + k, JSON.stringify(v)); } catch {} },
    };

    // ---------------------------------------------------------
    // 1. STATE
    // ---------------------------------------------------------
    let use24Hour = store.get('use24', false);
    let orbState = 'idle'; // 'idle' | 'listening' | 'thinking' | 'speaking'
    let activeCardType = null;
    let cardReturnTimeout = null;
    const CARD_DISPLAY_MS = 20000;      // a card you opened yourself
    const CARD_AUTO_MS = 7000;          // a card a command or question opened
    let cardAuto = false;               // set while a spoken/typed command is being handled
    let toastTimer = null;
    let D = { items: [], weather: null, memories: [], people: [], code: [], music: { linked: false }, owner: 'Chris', selfEdit: false };
    let loaded = false;
    let lastAnswer = { q: '', text: '', pending: false };
    let activeNoteId = null;
    let musicTick = 0;

    // Timer (kept across reloads)
    let timer = store.get('timer', { total: 300, endsAt: 0, remaining: 300, running: false });
    let lastTimerCommandAt = 0; // when a timer command was last accepted (repeats within 3 seconds are ignored)

    const ENDPOINT = () => `${$('ownerPanel').dataset.project}/functions/v1/joshua-owner`;
    function api(mode, body = {}, timeoutMs = 15000, signal = null) {
      const limit = new AbortController();
      const t = setTimeout(() => limit.abort(), timeoutMs);
      const combined = signal && AbortSignal.any ? AbortSignal.any([limit.signal, signal]) : (signal || limit.signal);
      return window.joshuaOwnerFetch(mode ? `${ENDPOINT()}?mode=${mode}` : ENDPOINT(), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', signal: combined, body: JSON.stringify(body),
      }).catch((e) => { if (e && e.name === 'TypeError') checkPortalMoved(); throw e; }).finally(() => clearTimeout(t));
    }
    // The Portal's public address changes when it restarts. If it can't be reached, look up where it is now and reload there.
    let lastMoveCheck = 0;
    async function checkPortalMoved() {
      if (Date.now() - lastMoveCheck < 20000) return;
      lastMoveCheck = Date.now();
      try {
        const r = await fetch('https://api.github.com/repos/chrishinojosapro/Joshua/contents/portal.json?ref=portal-address', { headers: { Accept: 'application/vnd.github.raw+json' }, cache: 'no-store' });
        const j = await r.json();
        const now = document.getElementById('ownerPanel').dataset.project;
        if (j && /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(j.url || '') && j.url !== now) {
          showToast('Joshua moved to a new address. Reconnecting…');
          setTimeout(() => location.reload(), 1200);
        } else {
          showToast("Can't reach Joshua's Portal right now. Retrying…");
          setTimeout(() => { refreshAll().catch(() => {}); }, 30000);
        }
      } catch {}
    }
    async function apiJson(mode, body, timeoutMs) {
      const r = await api(mode, body, timeoutMs);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Joshua is unavailable right now.');
      return j;
    }

    const items = (kind) => D.items.filter((i) => i.kind === kind);
    const byWhen = (a, b) => String(a.when_at || '9999').localeCompare(String(b.when_at || '9999'));

    async function refreshAll() {
      try {
        const j = await apiJson('display', { action: 'load' }, 20000);
        D = { ...D, ...j };
        loaded = true;
        updateGlanceWidgets();
        if (activeCardType && activeCardType !== 'answer') renderActiveCard();
      } catch (e) {
        if (!(e && e.name === 'TypeError')) showToast(e.message || 'Could not load your display.'); // unreachable: checkPortalMoved says so
      }
    }
    async function refreshMusic() {
      try {
        D.music = await apiJson('now-playing', {}, 10000);
        updateGlanceWidgets();
        if (activeCardType === 'music') renderActiveCard();
      } catch {}
    }

    async function addItem(kind, fields) {
      const j = await apiJson('display', { action: 'add', kind, ...fields });
      D.items.unshift(j.item);
      updateGlanceWidgets();
      return j.item;
    }
    async function updateItem(id, fields) {
      const j = await apiJson('display', { action: 'update', id, fields });
      D.items = D.items.map((i) => (i.id === id ? j.item : i));
      if (fields && fields.done === true) dropSnoozeFor(id); // turning an alarm off cancels its snooze too
      updateGlanceWidgets();
      return j.item;
    }
    async function deleteItem(id) {
      await apiJson('display', { action: 'delete', id });
      D.items = D.items.filter((i) => i.id !== id);
      dropSnoozeFor(id); // so does deleting it
      updateGlanceWidgets();
    }

    // ---------------------------------------------------------
    // 2. TIME HELPERS ("tomorrow at 3pm", "5:30 PM", "in 20 minutes")
    // ---------------------------------------------------------
    function parseWhen(text) {
      let s = ` ${text} `;
      const now = new Date();
      let date = null, hasTime = false;
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const inRel = /\bin\s+(\d+)\s*(minutes?|mins?|hours?|hrs?)\b/i.exec(s);
      if (inRel) {
        const n = Number(inRel[1]);
        date = new Date(now.getTime() + n * (/^h/i.test(inRel[2]) ? 3600e3 : 60e3));
        return { date, rest: s.replace(inRel[0], ' ').replace(/\s+/g, ' ').trim(), hasTime: true };
      }
      const dayWords = /\b(today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.exec(s);
      if (dayWords) {
        const w = dayWords[1].toLowerCase();
        if (w === 'tomorrow') day.setDate(day.getDate() + 1);
        else if (w !== 'today' && w !== 'tonight') {
          const idx = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].indexOf(w);
          let diff = (idx - day.getDay() + 7) % 7; if (diff === 0) diff = 7;
          day.setDate(day.getDate() + diff);
        }
        s = s.replace(dayWords[0], ' ');
        if (w === 'tonight') { day.setHours(20, 0, 0, 0); date = new Date(day); }
      }
      const tm = /\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?=\s|$|[,.])/i.exec(s.replace(/\b\d+\s*(minutes?|mins?|hours?|seconds?)\b/gi, ' '));
      const looksLikeTime = tm && (tm[2] || tm[3] || /\bat\s+\d/i.test(tm[0]));
      if (looksLikeTime) {
        let h = Number(tm[1]); const m = Number(tm[2] || 0); const ap = (tm[3] || '').toLowerCase();
        if (ap.startsWith('p') && h < 12) h += 12;
        if (ap.startsWith('a') && h === 12) h = 0;
        if (!ap && h <= 7) h += 12; // "at 5" means 5 PM
        const d = new Date(day); d.setHours(h, m, 0, 0);
        if (!dayWords && d < now) d.setDate(d.getDate() + 1);
        date = d; hasTime = true;
        s = s.replace(tm[0], ' ');
      } else if (dayWords && !date) {
        date = new Date(day); date.setHours(9, 0, 0, 0);
      }
      return { date, rest: s.replace(/\b(at|on|for)\s*$/i, '').replace(/\s+/g, ' ').trim(), hasTime };
    }
    const fmtTime = (d) => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: !use24Hour });
    function fmtWhen(iso) {
      if (!iso) return 'No time set';
      const d = new Date(iso), now = new Date();
      const t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - t0) / 864e5);
      const dayLabel = diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : diff === -1 ? 'Yesterday' : d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
      return `${dayLabel} · ${fmtTime(d)}`;
    }
    function alarmTimeOf(a) { return (a.data && a.data.time) || '7:00 AM'; }
    function alarmMinutes(str, guess = false) {
      const m = /(\d{1,2})(?:(?::|\s)([0-5]\d))?\s*(a\.?\s?m\.?|p\.?\s?m\.?)?(?!\s*(?:minutes?|mins?|hours?|seconds?))/i.exec(str || '');
      if (!m) return null;
      let h = Number(m[1]); const min = Number(m[2] || 0); const ap = (m[3] || '').toLowerCase().replace(/[.\s]/g, '');
      if (h > 23 || min > 59) return null;
      if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0;
      if (!ap && guess && h >= 1 && h <= 12) {
        // no am/pm: "the next 7 o'clock" (or "tonight"/"this evening" means pm)
        if (/\b(tonight|evening|afternoon|pm)\b/i.test(str)) { if (h < 12) h += 12; }
        else if (!/\b(morning|am)\b/i.test(str)) {
          const now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes();
          const am = (h % 12) * 60 + min, pm = am + 720;
          return ((am - nowMin + 1440) % 1440) <= ((pm - nowMin + 1440) % 1440) ? am : pm;
        }
      }
      return h * 60 + min;
    }
    // once (default), every day, weekdays or weekends
    function alarmRepeat(str) {
      const x = String(str || '').toLowerCase();
      if (/\b(weekdays?|every weekday|monday (?:through|to|thru) friday|work ?days?)\b/.test(x)) return 'weekdays';
      if (/\b(weekends?|every weekend|saturday and sunday)\b/.test(x)) return 'weekends';
      if (/\b(every ?day|daily|every morning|every night|each day|every evening)\b/.test(x)) return 'daily';
      return 'once';
    }
    function repeatOf(a) { return (a.data && a.data.repeat) || 'daily'; } // alarms from before repeat existed rang daily
    const REPEAT_LABEL = { once: 'Once', daily: 'Every day', weekdays: 'Weekdays', weekends: 'Weekends' };
    function normAlarm(str) {
      const mins = alarmMinutes(str, true); if (mins === null) return null;
      const d = new Date(); d.setHours(Math.floor(mins / 60), mins % 60, 0, 0);
      return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    }

    // ---------------------------------------------------------
    // 3. ORB STATE & VOICE
    // ---------------------------------------------------------
    // Conversation mode: after Joshua answers, the mic opens again by itself until you stop talking.
    let convoOn = localStorage.getItem('jsd-convo') !== 'off';
    let convoActive = false; // you started talking, and haven't gone quiet yet
    let convoTimer = null;
    function paintConvo() {
      const b = $('convoBtn'); if (!b) return;
      b.classList.toggle('text-emerald-300', convoOn); b.classList.toggle('bg-emerald-500/20', convoOn); b.classList.toggle('border-emerald-400/40', convoOn);
      b.classList.toggle('text-slate-400', !convoOn);
      b.title = convoOn ? 'Conversation mode is on: the mic reopens after Joshua answers' : 'Conversation mode is off: tap the mic each time';
      b.setAttribute('aria-pressed', String(convoOn));
    }
    window.toggleConvo = () => {
      convoOn = !convoOn; localStorage.setItem('jsd-convo', convoOn ? 'on' : 'off');
      if (!convoOn) { convoActive = false; clearTimeout(convoTimer); }
      paintConvo();
      showToast(convoOn ? 'Conversation mode on. Keep talking after Joshua answers.' : 'Conversation mode off. Tap the mic each time.');
    };
    function endConvo() { convoActive = false; clearTimeout(convoTimer); }
    function setOrbState(newState, customLabel) {
      const prev = orbState;
      orbState = newState;
      if (newState === 'idle' && (prev === 'speaking' || prev === 'thinking') && convoOn && convoActive && !document.hidden) {
        clearTimeout(convoTimer);
        convoTimer = setTimeout(() => { if (orbState === 'idle' && convoActive && !playing && !replyAbort) startVoiceRecognition(); }, 500);
      }
      // waiting: listen for his name. Talking: listen for his name too, so "Joshua" cuts him off.
      if ((newState === 'idle' && !convoActive) || newState === 'speaking') scheduleStandby();
      else if (newState !== 'idle') stopStandby();
      const map = {
        idle: wakeOn ? 'Say “Joshua” to talk, or tap the orb.' : 'Tap to talk to Joshua or ask a question.',
        listening: 'Listening... speak now',
        thinking: 'Joshua is thinking...',
        speaking: 'Joshua is talking',
      };
      $('orbPromptLabel').textContent = customLabel || map[newState] || map.idle;
    }
    // ----- Vosk (Portal app 1.5+): speech recognition inside the app itself, always on. Each phrase arrives
    // the moment you stop talking, with what you're saying shown while you say it. No Whisper round trip.
    const VOSK = !!(window.JoshuaNative && window.JoshuaNative.hasVosk && window.JoshuaNative.hasVosk());
    let voskListening = false, voskPartial = '', voskTimer = null;
    function voskListen() {
      voskListening = true; voskPartial = '';
      setOrbState('listening', 'Listening...');
      clearTimeout(voskTimer);
      voskTimer = setTimeout(() => { if (voskListening && !voskPartial) { voskListening = false; endConvo(); setOrbState('idle'); } }, 8000);
    }
    // what the mic picks up from the room: "the", "huh", "um and"... not worth sending
    const NOISE_WORDS = new Set(['the', 'a', 'an', 'uh', 'um', 'umm', 'huh', 'hmm', 'mm', 'oh', 'ah', 'and', 'but', 'so', 'it', 'is', 'i', 'in', 'of', 'to', 'that', 'this', 'he', 'she', 'they', 'you', 'what']);
    function isNoise(t) {
      const words = String(t).toLowerCase().replace(/[^a-z' ]+/g, ' ').split(/\s+/).filter(Boolean);
      return !words.length || words.every((w) => NOISE_WORDS.has(w));
    }
    function voskDone(text) {
      if (isNoise(text)) { if (voskListening) voskListen(); return; } // keep listening for you
      voskListening = false; clearTimeout(voskTimer);
      const t = String(text || '').trim();
      if (!t) { endConvo(); setOrbState('idle'); return; }
      $('commandInput').value = '';
      submitQuery(t);
    }
    function voskWake() { // you said his name: chime and listen (cutting him off if he's talking)
      if (playing || orbState === 'speaking' || replyAbort) stopSpeaking();
      convoActive = true;
      wakeChime();
      voskListen();
    }
    // Vosk hears fast; Whisper (on the Portal, ~1.5 s) writes down the same audio more accurately
    async function accurate(voskText, pcm) {
      if (!pcm) return voskText;
      setOrbState('thinking', 'Joshua is listening back...');
      try {
        const j = await apiJson('hear', { pcm }, 8000);
        const t = String(j.text || '').trim();
        if (t && !isNoise(t) && !/^\[.*\]$|^\(.*\)$/.test(t)) return t;
      } catch {}
      return voskText;
    }
    let heardAlts = null; // Vosk's other guesses for what you just said; Joshua autocorrects with them
    window.onVosk = (kind, text, pcm, alts) => {
      const t = String(text || '').trim();
      if (kind === 'error') { console.warn('Vosk:', t); return; }
      if (!t || kind === 'ready') return;
      if (kind === 'partial') {
        if (voskListening) { voskPartial = t; clearTimeout(voskTimer); $('orbPromptLabel').textContent = `“${t}”`; return; }
        // his name, heard mid-phrase: react right away instead of waiting for the end of the sentence
        if (wakeOn && !ringing && WAKE_RE.test(t)) voskWake();
        return;
      }
      // a finished phrase
      if (ringing) { ringWords(t); return; }
      if (voskListening) {
        if (!/[a-z]{2,}/i.test(t.replace(WAKE_RE, ' '))) { voskListen(); return; } // just his name: keep listening
        if (isNoise(t)) { voskListen(); return; }
        voskListening = false; clearTimeout(voskTimer);
        heardAlts = Array.isArray(alts) && alts.length > 1 ? { alts: alts.slice(0, 3), at: Date.now() } : null;
        if (pcm) accurate(t, pcm).then(voskDone); else voskDone(t);
        return;
      }
      if (wakeOn && WAKE_RE.test(t)) {
        voskWake();
        if (/[a-z]{2,}/i.test(t.replace(WAKE_RE, ' '))) {
          voskListening = false; clearTimeout(voskTimer);
          heardAlts = Array.isArray(alts) && alts.length > 1 ? { alts: alts.slice(0, 3), at: Date.now() } : null;
          if (pcm) accurate(t, pcm).then(voskDone); else voskDone(t);
        }
      }
    };
    function handleOrbClick() {
      if (orbState === 'speaking') { endConvo(); stopSpeaking(); return; }
      if (orbState === 'listening' && voskListening) { if (voskPartial) voskDone(voskPartial); else { voskListening = false; endConvo(); setOrbState('idle'); } return; }
      if (orbState === 'listening') { if (rec) finishListening(); else { endConvo(); stopListening(); setOrbState('idle'); } return; }
      convoActive = true;
      startVoiceRecognition();
    }

    let recognition = null;
    let rec = null; // the Whisper recorder (Portal app)
    function stopListening() {
      if (voskListening) { voskListening = false; clearTimeout(voskTimer); }
      try { recognition && recognition.abort(); } catch {}
      recognition = null;
      if (rec) rec.stop(true);
    }
    // Browsers with speech recognition (Chrome) use it; the Portal has none, so there the page records and Joshua transcribes on the Portal.
    function startVoiceRecognition() {
      clearTimeout(convoTimer);
      if (orbState === 'listening') return;
      stopStandby();
      stopSpeaking();
      if (VOSK) return voskListen();
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (SR && !window.JoshuaNative) return startWebSpeech(SR);
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) return startWhisper();
      showToast("Voice input isn't available here. Type your question instead.");
      $('commandInput').focus();
    }
    function startWebSpeech(SR) {
      try {
        recognition = new SR();
        recognition.lang = 'en-US';
        recognition.interimResults = true;
        setOrbState('listening');
        let finalText = '';
        recognition.onresult = (ev) => {
          let interim = '';
          for (let i = ev.resultIndex; i < ev.results.length; i++) {
            if (ev.results[i].isFinal) finalText += ev.results[i][0].transcript; else interim += ev.results[i][0].transcript;
          }
          $('commandInput').value = finalText || interim;
        };
        recognition.onerror = (ev) => {
          if (ev.error === 'not-allowed') { endConvo(); showToast('Allow the microphone to talk to Joshua.'); }
          else if (ev.error !== 'aborted' && ev.error !== 'no-speech') showToast("The mic didn't work. Try again.");
        };
        recognition.onend = () => {
          recognition = null;
          const text = (finalText || $('commandInput').value).trim();
          $('commandInput').value = '';
          if (text) submitQuery(text); else { endConvo(); if (orbState === 'listening') setOrbState('idle'); }
        };
        recognition.start();
      } catch { setOrbState('idle'); showToast("The mic didn't start. Try again."); }
    }
    async function startWhisper() {
      let stream;
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } }); }
      catch { endConvo(); showToast('Allow the microphone to talk to Joshua.'); return; }
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = ctx.createMediaStreamSource(stream);
      const node = ctx.createScriptProcessor(4096, 1, 1);
      const chunks = []; let heard = false, quietSince = performance.now(), started = performance.now(), done = false;
      // Send overlapping 3 second windows while the mic is still recording so Whisper
      // can work before the user finishes. The 0.5 second overlap helps preserve words
      // at window boundaries.
      const windowSamples = 48000, stepSamples = 40000;
      let capturedSamples = 0, nextWindowStart = 0, transcriptionQueue = Promise.resolve();
      const transcripts = [];
      const ratio = ctx.sampleRate / 16000;
      const enqueueTranscription = (start, end) => {
        const all = new Int16Array(capturedSamples); let offset = 0;
        for (const part of chunks) { all.set(part, offset); offset += part.length; }
        const pcm = all.subarray(start, end);
        const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength); let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        const encoded = btoa(bin);
        transcriptionQueue = transcriptionQueue.then(async () => {
          const j = await apiJson('hear', { pcm: encoded }, 60000);
          if (j.text?.trim()) transcripts.push(j.text.trim());
        });
      };
      node.onaudioprocess = (e) => {
        if (done) return;
        const x = e.inputBuffer.getChannelData(0);
        let sum = 0; for (let i = 0; i < x.length; i++) sum += x[i] * x[i];
        const level = Math.sqrt(sum / x.length);
        const now = performance.now();
        if (level > 0.012) { heard = true; quietSince = now; }
        const out = new Int16Array(Math.floor(x.length / ratio));
        for (let i = 0; i < out.length; i++) {
          const start = Math.floor(i * ratio), end = Math.max(start + 1, Math.min(x.length, Math.floor((i + 1) * ratio)));
          let sum = 0; for (let j = start; j < end; j++) sum += x[j];
          out[i] = Math.max(-1, Math.min(1, sum / (end - start))) * 32767;
        }
        chunks.push(out);
        capturedSamples += out.length;
        while (capturedSamples - nextWindowStart >= windowSamples) {
          enqueueTranscription(nextWindowStart, nextWindowStart + windowSamples);
          nextWindowStart += stepSamples;
        }
        if ((heard && now - quietSince > 700) || now - started > 15000 || (!heard && now - started > 7000)) finish(false);
      };
      src.connect(node); node.connect(ctx.destination);
      setOrbState('listening', 'Listening... tap the orb when you\'re done');
      const finish = async (cancel) => {
        if (done) return; done = true; rec = null;
        try { node.disconnect(); src.disconnect(); } catch {}
        stream.getTracks().forEach((t) => t.stop());
        ctx.close().catch(() => {});
        if (cancel) { endConvo(); setOrbState('idle'); return; }
        if (!heard) { const wasConvo = convoActive && convoOn; endConvo(); setOrbState('idle'); if (!wasConvo) showToast("Didn't hear anything. Tap the orb and try again."); return; }
        if (capturedSamples - nextWindowStart >= 6400) enqueueTranscription(nextWindowStart, capturedSamples);
        setOrbState('thinking', 'Joshua is listening back...');
        try {
          await transcriptionQueue;
          const heardText = transcripts.reduce((merged, part) => {
            if (!merged) return part;
            const left = merged.toLowerCase().split(/\s+/), right = part.split(/\s+/);
            let overlap = 0;
            for (let n = Math.min(6, left.length, right.length); n > 0; n--) {
              if (left.slice(-n).join(' ') === right.slice(0, n).join(' ').toLowerCase()) { overlap = n; break; }
            }
            return `${merged} ${part.split(/\s+/).slice(overlap).join(' ')}`.trim();
          }, '');
          if (heardText) {
            $('commandInput').value = '';
            submitQuery(heardText);
          }
          else { endConvo(); setOrbState('idle'); showToast("Didn't catch that. Tap the orb to try again."); }
        } catch (e) { endConvo(); setOrbState('idle'); showToast(e.message || "Couldn't understand that. Try again."); }
      };
      rec = { stop: (cancel) => finish(cancel) };
    }
    // Tapping the orb while listening sends what was said so far
    window.micTapped = () => { if (orbState === 'listening') { handleOrbClick(); return; } convoActive = true; startVoiceRecognition(); };
    function finishListening() { if (rec) rec.stop(false); else stopListening(); }

    // Joshua's voice (MP3 pieces from his brain, played in order)
    // iPhones and iPads only let a player make sound once a tap has started it, and that permission belongs to
    // that one player. So there is a single player for everything he says, and the first tap anywhere unlocks it.
    const audioQueue = []; let playing = false; let streamDone = true;
    const voiceEl = new Audio(); voiceEl.setAttribute('playsinline', '');
    const SILENCE = (() => { // 0.1 s of silent WAV
      const n = 800, b = new Uint8Array(44 + n), v = new DataView(b.buffer);
      const str = (o, t) => { for (let k = 0; k < t.length; k++) b[o + k] = t.charCodeAt(k); };
      str(0, 'RIFF'); v.setUint32(4, 36 + n, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true); str(36, 'data'); v.setUint32(40, n, true);
      b.fill(128, 44);
      return `data:audio/wav;base64,${btoa(String.fromCharCode.apply(null, b))}`;
    })();
    let voiceUnlocked = false, voiceBlocked = false, voiceTurn = 0, swallowClickUntil = 0;
    function voiceDone(turn) { if (turn !== voiceTurn) return; voiceTurn++; playing = false; voiceBlocked = false; playNext(); }
    let nowTalking = null;
    function startVoice(turn) {
      voiceEl.play().then(() => { if (turn === voiceTurn) { if (playing) showWho(nowTalking, 'talking'); voiceUnlocked = true; voiceBlocked = false; } }).catch((e) => {
        if (turn !== voiceTurn) return; // stopped or replaced meanwhile
        if (e && e.name === 'NotAllowedError') { voiceBlocked = true; voiceUnlocked = false; setOrbState('speaking', 'Tap anywhere to hear Joshua'); } // keep it: the tap plays it
        else voiceDone(turn);
      });
    }
    function playNext() {
      if (playing) return;
      const next = audioQueue.shift();
      if (!next) { showWho(nowTalking, streamDone ? 'last' : 'waiting'); if (streamDone) setOrbState('idle'); return; }
      playing = true;
      nowTalking = next.who || null;
      setOrbState('speaking');
      const turn = ++voiceTurn;
      voiceEl.onended = voiceEl.onerror = () => voiceDone(turn);
      voiceEl.src = `data:audio/mpeg;base64,${next.audio}`;
      startVoice(turn);
    }
    function unlockVoice(e) {
      try { if (audioCtx && audioCtx.state !== 'running') audioCtx.resume().catch(() => {}); } catch {}
      if (voiceBlocked) { // he's waiting to speak: this tap lets him, and does nothing else
        if (e.type !== 'keydown') swallowClickUntil = Date.now() + 700;
        voiceBlocked = false; setOrbState('speaking'); startVoice(voiceTurn);
        return;
      }
      if (voiceUnlocked || playing) return;
      const turn = ++voiceTurn;
      voiceEl.onended = voiceEl.onerror = null;
      voiceEl.src = SILENCE;
      voiceEl.play().then(() => { voiceUnlocked = true; }).catch(() => { if (turn === voiceTurn) voiceUnlocked = false; });
    }
    for (const type of ['touchend', 'click', 'keydown']) document.addEventListener(type, (e) => {
      if (type === 'click' && Date.now() < swallowClickUntil) { swallowClickUntil = 0; e.stopPropagation(); e.preventDefault(); return; }
      const waiting = voiceBlocked;
      unlockVoice(e);
      if (type === 'click' && waiting) { swallowClickUntil = 0; e.stopPropagation(); e.preventDefault(); }
    }, true);
    function stopSpeaking() {
      audioQueue.length = 0;
      if (playing) { voiceTurn++; try { voiceEl.pause(); } catch {} showWho(nowTalking, 'last'); }
      playing = false; voiceBlocked = false;
      if (replyAbort) { replyAbort.abort(); replyAbort = null; }
      if (orbState === 'speaking') setOrbState('idle');
    }

    // ---------------------------------------------------------
    // 4. INTENT ROUTER: show cards and save things here; everything else goes to Joshua
    // ---------------------------------------------------------
    $('commandForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const q = $('commandInput').value.trim();
      if (!q) return;
      $('commandInput').value = '';
      submitQuery(q);
    });


    // Spoken commands come in all shapes: "Joshua, can you please set a timer for five minutes?"
    const NUM_WORDS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, ninety: 90 };
    function wordsToNumbers(t) {
      return t
        .replace(/\b(twenty|thirty|forty|fifty)[\s-](one|two|three|four|five|six|seven|eight|nine)\b/gi, (_, a, b) => String(NUM_WORDS[a.toLowerCase()] + NUM_WORDS[b.toLowerCase()]))
        .replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|ninety)\b/gi, (w) => String(NUM_WORDS[w.toLowerCase()]))
        .replace(/\bhalf an hour\b/gi, '30 minutes').replace(/\ban hour and a half\b/gi, '90 minutes').replace(/\ba minute and a half\b/gi, '90 seconds')
        .replace(/\b(?:a|an)\s+(second|minute|hour)\b/gi, '1 $1')
        .replace(/(\d)\s*-\s*(sec|min|hour)/gi, '$1 $2'); // "5-minute"
    }
    function plainCommand(t) {
      let x = String(t).trim().replace(/[?!.]+$/, '');
      for (let i = 0; i < 3; i++) {
        x = x.replace(/^(?:(?:hey|hi|ok|okay|yo|so|um|uh|alright|all right)[\s,]+)?(?:joshua|josh)[\s,.!:]*/i, '')
          .replace(/^(?:can|could|would|will) you(?: please)?\s+|^please\s+|^(?:i need|i want|i'd like) you to\s+|^go ahead and\s+|^(?:can|could) i get\s+/i, '')
          .replace(/^(?:i need|i want|i'd like|give me|get me)\s+(?=an?\s+(?:\d+|[a-z]+)[\s-]*(?:sec|min|hour)|an?\s+timer)/i, 'set ')
          .trim();
      }
      return wordsToNumbers(x).replace(/\s+please$/i, '').trim();
    }
    // "1 hour 30 minutes", "90 seconds", "5 min"
    function durationSeconds(q) {
      let total = 0;
      const re = /(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b/gi;
      let m;
      while ((m = re.exec(q))) {
        const n = parseFloat(m[1]); const u = m[2].toLowerCase();
        total += u.startsWith('h') ? n * 3600 : u.startsWith('s') ? n : n * 60;
      }
      return Math.round(total);
    }
    // what a question is about, when that's on the display
    function topicCard(q) {
      if (/\b(weather|forecast|temperature|degrees|rain(?:ing|y)?|snow(?:ing)?|sunny|cloudy|humid(?:ity)?|windy|umbrella|jacket|hot|cold|warm|chilly|outside|storm)\b/.test(q)) return 'weather';
      if (/\btimers?\b/.test(q)) return 'timer';
      if (/\balarms?\b/.test(q)) return 'alarms';
      if (/\b(calendar|schedule|appointments?|meetings?|agenda|events?)\b|\bwhat do i have\b|\bam i (busy|free)\b|\bplans? (for )?(today|tonight|tomorrow|this week)\b/.test(q)) return 'calendar';
      if (/\breminders?\b/.test(q)) return 'reminders';
      if (/\b(tasks?|to-?dos?|to do list)\b/.test(q)) return 'tasks';
      if (/\bnotes?\b/.test(q) && !/\bnoted\b/.test(q)) return 'notes';
      if (/\bwhat(?:'s| is) (?:this |that )?(?:song|playing)\b|\bwhat song\b|\bwho(?:'s| is) (?:this|singing)\b|\bnow playing\b/.test(q)) return 'music';
      return null;
    }

    // The display did it itself: in a conversation Joshua says so out loud (and then listens again);
    // otherwise the orb just goes back to waiting.
    let lastConfirm = '';
    function finishLocal() {
      const line = lastConfirm; lastConfirm = '';
      if (convoActive && line) sayLine(line);
      else if (orbState !== 'idle') setOrbState('idle');
    }
    async function sayLine(text) {
      stopSpeaking();
      setOrbState('thinking');
      const controller = new AbortController();
      replyAbort = controller; streamDone = false;
      let got = false;
      try {
        const r = await api('say', { text, voice: true }, 20000, controller.signal);
        if (!r.ok) throw new Error('no voice');
        const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read(); if (done) break;
          buf += value; let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
            if (!line) continue;
            let ev; try { ev = JSON.parse(line); } catch { continue; }
            if (ev.t === 'audio') { got = true; audioQueue.push(ev); playNext(); }
          }
        }
      } catch { /* the toast already said it */ }
      finally {
        streamDone = true;
        if (replyAbort === controller) replyAbort = null;
        if (!got && !playing) setOrbState('idle');
      }
    }
    async function submitQuery(rawQuery) {
      // spoken times come back like "6.30am" or "5 p.m."
      rawQuery = String(rawQuery).trim().replace(/\b(\d{1,2})\.(\d{2})(?!\d)/g, '$1:$2').replace(/\b([ap])\.\s?m\.?/gi, '$1m').replace(/[.!]+$/, '');
      rawQuery = plainCommand(rawQuery);
      const q = rawQuery.toLowerCase();
      // "stop listening", "go to sleep", "goodbye"...: end the conversation; he waits for his name again
      if (isStop(q)) {
        endConvo(); stopListening(); stopSpeaking();
        setOrbState('idle', wakeOn ? 'Okay. Say “Joshua” when you need me.' : 'Okay. Tap the orb when you need me.');
        return;
      }
      cardAuto = true; lastConfirm = '';
      let handled = false;
      try {
        handled = await (async () => {
        // --- things the display does itself
        let m;
        if ((m = /^(?:add|create|new)\s+(?:a\s+)?task:?\s+(.+)/i.exec(rawQuery)) || (m = /^(?:add)\s+(.+?)\s+to\s+my\s+(?:tasks|to-?do(?: list)?)$/i.exec(rawQuery))) {
          const it = await addItem('task', { title: m[1].trim() });
          openSmartCard('tasks'); showToast(`Added task "${it.title}"`); return true;
        }
        if ((m = /^remind me\s+(?:to\s+)?(.+)/i.exec(rawQuery)) || (m = /^(?:add|set|create)\s+(?:a\s+)?reminder:?\s+(?:to\s+)?(.+)/i.exec(rawQuery))) {
          const w = parseWhen(m[1]);
          const it = await addItem('reminder', { title: w.rest.replace(/^to\s+/i, ''), when_at: w.date ? w.date.toISOString() : null });
          openSmartCard('reminders'); showToast(`I'll remind you ${it.when_at ? fmtWhen(it.when_at).toLowerCase() : ''}: ${it.title}`); return true;
        }
        if (/\balarms?\b/.test(q) && (/^(?:what|which|when|do i have|is|are|have i got|tell me)\b/.test(q) || /\bmy alarms\b$/.test(q)) && !/\b(set|add|create|make|turn|switch|cancel|delete|remove|change|move)\b/.test(q)) {
          const on = items('alarm').filter((a) => !a.done);
          openSmartCard('alarms');
          if (!on.length) { showToast("You don't have any alarms on."); return; }
          const next = nextAlarm();
          const say = (a) => `${alarmTimeOf(a)}${repeatOf(a) === 'once' ? '' : ` ${REPEAT_LABEL[repeatOf(a)].toLowerCase()}`}`;
          showToast(on.length === 1 ? `Your alarm is set for ${say(on[0])}.` : `You have ${on.length} alarms: ${on.map(say).join(', ')}. The next one is ${alarmTimeOf(next)}.`);
          return;
        }
        if ((m = /\b(?:change|move|push|switch|reschedule|set)\s+(?:my\s+|the\s+)?(.*?)\s*alarm\s+(?:back\s+|forward\s+)?(?:to|for)\s+(.+)$/i.exec(q)) && (/\b(change|move|push|switch|reschedule)\b/.test(q) || (/^set (?:my|the)\s+(?:\S+\s+)?alarm to\b/.test(q) && items('alarm').length >= 1)) && !/^(an?|another|new)\b/.test(m[1].trim())) {
          const list = items('alarm');
          const from = alarmMinutes(m[1], true);
          const pick = from !== null ? list.filter((a) => alarmMinutes(alarmTimeOf(a)) === from) : list.length === 1 ? list : [nextAlarm()].filter(Boolean);
          const time = normAlarm(m[2]);
          if (pick.length && time) {
            await updateItem(pick[0].id, { done: false, data: { ...(pick[0].data || {}), time, ...(/\b(every ?day|daily|weekdays?|weekends?)\b/.test(m[2]) ? { repeat: alarmRepeat(m[2]) } : {}) } });
            openSmartCard('alarms');
            showToast(`Moved your alarm to ${time}.`);
            return;
          }
        }
        if (/\balarms?\b/.test(q) && /\b(turn off|switch off|cancel|delete|remove|disable|clear|stop|get rid of|turn on|switch on|enable)\b/.test(q) && !ringing) {
          const on = /\b(turn on|switch on|enable)\b/.test(q);
          const list = items('alarm');
          const mins = alarmMinutes(q, true);
          let pick = /\ball\b|\bevery alarm\b/.test(q) ? list
            : mins !== null ? list.filter((a) => alarmMinutes(alarmTimeOf(a)) === mins)
            : list.length === 1 ? list : (on ? [] : [nextAlarm()].filter(Boolean));
          if (!pick.length) { openSmartCard('alarms'); showToast(list.length ? 'Which alarm? Say its time, like "turn off my 6:30 alarm".' : "You don't have any alarms."); return true; }
          const remove = /\b(delete|remove|get rid of|clear)\b/.test(q);
          for (const a of pick) { if (remove) await deleteItem(a.id); else await updateItem(a.id, { done: !on }); }
          openSmartCard('alarms');
          const what = pick.length === 1 ? `${alarmTimeOf(pick[0])} alarm` : `${pick.length} alarms`;
          const are = pick.length === 1 ? 'is' : 'are';
          showToast(remove ? `Deleted your ${what}.` : on ? `Your ${what} ${are} on.` : `Your ${what} ${are} off.`);
          return true;
        }
        if ((m = /^(?:set|add|create|make|start|put)\s+(?:an?\s+|my\s+|another\s+|a new\s+|new\s+|one more\s+)?alarm\s*(?:for\s+|at\s+|to\s+)?(.+)/i.exec(rawQuery)) || (m = /^wake me(?: up)?\s*(.+)/i.exec(rawQuery)) || (m = /^alarm\s+(?:for\s+|at\s+)?(.+)/i.exec(rawQuery))) {
          const time = normAlarm(m[1]);
          if (!time) { openSmartCard('alarms'); showToast('What time? Say something like "set an alarm for 6:30 AM".'); return true; }
          const repeat = alarmRepeat(m[1]);
          const label = m[1]
            .replace(/(\d{1,2})(?:(?::|\s)[0-5]\d)?\s*(a\.?\s?m\.?|p\.?\s?m\.?)?/i, '')
            .replace(/\b(every ?day|daily|every morning|every night|every evening|each day|weekdays?|every weekday|weekends?|every weekend|monday (?:through|to|thru) friday|tomorrow|today|tonight|in the morning|this morning|this evening|at|for|on|o'?clock)\b/gi, '')
            .replace(/^\s*(called|named|labeled|to)\s*/i, '').replace(/\s+/g, ' ').trim();
          await addItem('alarm', { title: label ? label[0].toUpperCase() + label.slice(1) : 'Alarm', data: { time, repeat } });
          openSmartCard('alarms');
          showToast(`Alarm set for ${time}${repeat === 'once' ? '' : `, ${REPEAT_LABEL[repeat].toLowerCase()}`}.`);
          return true;
        }
        if ((m = /^(?:add|put|schedule)\s+(.+?)\s+(?:to|on|in)\s+(?:my\s+)?calendar\b(.*)$/i.exec(rawQuery)) || (m = /^(?:add|create|new)\s+(?:an?\s+)?(?:event|appointment|meeting):?\s+(.+)$/i.exec(rawQuery))) {
          const w = parseWhen(`${m[1]} ${m[2] || ''}`);
          if (!w.date) { showToast('Say when, like "add dentist to my calendar tomorrow at 3pm".'); return true; }
          const it = await addItem('event', { title: w.rest, when_at: w.date.toISOString() });
          openSmartCard('calendar'); showToast(`Added "${it.title}" ${fmtWhen(it.when_at).toLowerCase()}`); return true;
        }
        if ((m = /^(?:take|make|add|write)\s+(?:a\s+)?note:?\s+(.+)/i.exec(rawQuery)) || (m = /^note:\s*(.+)/i.exec(rawQuery))) {
          const text = m[1].trim();
          const it = await addItem('note', { title: text.split(/[.!?\n]/)[0].slice(0, 60), body: text });
          activeNoteId = it.id; openSmartCard('notes'); showToast('Note saved'); return true;
        }
        if (/\btimer\b/.test(q) || /^(?:count ?down|countdown)\b/.test(q)) {
          if (/\b(cancel|stop|clear|delete|end|turn off|reset)\b/.test(q)) {
            timer.running = false; timer.remaining = 0; saveTimer(); openSmartCard('timer'); showToast('Timer canceled'); return true;
          }
          if (/\b(pause|hold)\b/.test(q) && timer.running) { timer.remaining = timerLeft(); timer.running = false; saveTimer(); openSmartCard('timer'); showToast('Timer paused'); return true; }
          if (/\b(resume|continue|unpause)\b/.test(q) && !timer.running && timer.remaining > 0) { timer.endsAt = Date.now() + timer.remaining * 1000; timer.running = true; saveTimer(); openSmartCard('timer'); return true; }
          const secs = durationSeconds(q);
          if (secs > 0 && /\b(set|start|make|put|create|add|for|in|need|give|timer)\b/.test(q)) {
            if (Date.now() - lastTimerCommandAt < 3000) return true; // repeat of a timer command just handled: ignore
            lastTimerCommandAt = Date.now();
            startTimer(secs); openSmartCard('timer'); return true;
          }
          openSmartCard('timer'); // "how much time is left on my timer?", "show the timer"
          if (/\b(how|left|remaining|much)\b/.test(q)) showToast(timer.running || timer.remaining ? `${formatSec(timerLeft())} left` : 'No timer running');
          return true;
        }
        // --- "show me ..." opens a card
        const show = /^(show|open|see|view|check|what(?:'s| is| are)|my|list)\b/i.test(q) || q.split(/\s+/).length <= 3;
        if (show) {
          const card =
            /\b(weather|forecast|temperature)\b/.test(q) ? 'weather'
            : /\balarms?\b/.test(q) ? 'alarms'
            : /\b(calendar|schedule|events?|agenda)\b/.test(q) ? 'calendar'
            : /\bnotes?\b/.test(q) ? 'notes'
            : /\breminders?\b/.test(q) ? 'reminders'
            : /\b(tasks?|to-?dos?)\b/.test(q) ? 'tasks'
            : /\b(memories|memory)\b/.test(q) ? 'memories'
            : /\b(people|contacts|friends|family)\b/.test(q) ? 'people'
            : /\b(code|canvas|changes)\b/.test(q) ? 'code'
            : /\btimers?\b/.test(q) ? 'timer'
            : /^(music|now playing|spotify)$|\bwhat'?s playing\b/.test(q) ? 'music'
            : null;
          if (card) { openSmartCard(card); if (card === 'music') refreshMusic(); return true; }
        }
        if (/^(pause|stop)( the)?( music)?$|^(resume|play)( the)? music$|^(next|skip)( song| track)?$|^previous( song| track)?$/.test(q)) {
          const action = /pause|stop/.test(q) ? 'pause' : /next|skip/.test(q) ? 'next' : /previous/.test(q) ? 'previous' : 'play';
          await musicControl(action); openSmartCard('music'); return true;
        }
        return false;
        })();
      } catch (e) {
        cardAuto = false;
        showToast(e.message || 'That did not save. Try again.');
        setOrbState('idle');
        return;
      }
      if (handled) { cardAuto = false; finishLocal(); return; }
      // --- everything else: ask Joshua. When it's clearly about something on the display, that card opens while he answers.
      const about = topicCard(q);
      if (about) { openSmartCard(about); if (about === 'music') refreshMusic(); }
      else closeSmartCard();
      cardAuto = false;
      askJoshua(rawQuery, { card: false });
    }

    let replyAbort = null;
    // Live video: Joshua sees the last few seconds of your camera with every message, and may speak up
    // on his own when the picture changes while it's quiet. Frames are never stored.
    const cam = { stream: null, frames: [], timer: null, grab: document.createElement('canvas'), tiny: document.createElement('canvas'), base: null, hits: 0, lastLook: 0, lastTalk: Date.now(), starting: false };
    cam.tiny.width = 32; cam.tiny.height = 24;
    function grabFrame(maxSide = 512, quality = 0.62) {
      const v = $('camVideo'); const w = v.videoWidth, h = v.videoHeight;
      if (!cam.stream || !w || !h) return null;
      const k = Math.min(1, maxSide / Math.max(w, h));
      cam.grab.width = Math.round(w * k); cam.grab.height = Math.round(h * k);
      cam.grab.getContext('2d').drawImage(v, 0, 0, cam.grab.width, cam.grab.height);
      try { return cam.grab.toDataURL('image/jpeg', quality); } catch { return null; }
    }
    function videoFrames() {
      if (!cam.stream) return [];
      const now = grabFrame(640, 0.7);
      if (now) { const f = $('camFlash'); f.classList.remove('opacity-60'); void f.offsetWidth; f.classList.add('opacity-60'); setTimeout(() => f.classList.remove('opacity-60'), 180); }
      return [...cam.frames.slice(-2), now].filter(Boolean);
    }
    function sceneChange() {
      const v = $('camVideo'); if (!v.videoWidth) return 0;
      const g = cam.tiny.getContext('2d', { willReadFrequently: true });
      g.drawImage(v, 0, 0, 32, 24);
      const px = g.getImageData(0, 0, 32, 24).data; const gray = new Uint8Array(768);
      for (let i = 0; i < 768; i++) gray[i] = (px[i * 4] * 3 + px[i * 4 + 1] * 6 + px[i * 4 + 2]) / 10;
      if (!cam.base) { cam.base = gray; return 0; }
      let sum = 0; for (let i = 0; i < 768; i++) sum += Math.abs(gray[i] - cam.base[i]);
      const diff = sum / 768; if (diff < 10) cam.base = gray;
      return diff;
    }
    function videoTick() {
      const f = grabFrame(); if (f) { cam.frames.push(f); if (cam.frames.length > 3) cam.frames.shift(); }
      const diff = sceneChange();
      cam.hits = diff > 24 ? cam.hits + 1 : 0;
      const now = Date.now();
      if (cam.hits >= 2 && orbState === 'idle' && !replyAbort && !playing && !document.hidden && now - cam.lastLook > 30000 && now - cam.lastTalk > 20000 && !$('ringOverlay').classList.contains('flex')) {
        cam.hits = 0; cam.base = null; cam.lastLook = now;
        askJoshua('', { look: true, card: false });
      }
    }
    window.toggleCamera = () => (cam.stream ? stopCamera() : startCamera());
    async function startCamera(quiet = false) {
      if (cam.starting || cam.stream || window.JoshuaNative) return;
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { if (!quiet) showToast("This device can't share video."); return; }
      cam.starting = true;
      try {
        cam.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 15, max: 15 } }, audio: false });
        $('camTile').classList.remove('hidden'); $('camTile').classList.add('flex'); // show it first: a hidden video never starts playing
        const v = $('camVideo'); v.srcObject = cam.stream; v.play().catch(() => {});
        $('camBtn').classList.add('text-rose-300', 'bg-rose-500/20', 'border-rose-400/40');
        cam.frames = []; cam.base = null; cam.lastLook = Date.now();
        cam.timer = setInterval(videoTick, 1000);
        localStorage.setItem('jsd-camera', 'on');
        if (!quiet) showToast('Live video on. Joshua can see you while you talk.');
      } catch (e) {
        cam.stream = null;
        if (!quiet) showToast(e && (e.name === 'NotAllowedError' || e.name === 'SecurityError') ? 'Camera access was blocked. Allow the camera for Joshua.' : "Couldn't start the camera.");
      } finally { cam.starting = false; }
    }
    function stopCamera() {
      clearInterval(cam.timer); cam.timer = null;
      if (cam.stream) cam.stream.getTracks().forEach((t) => t.stop());
      cam.stream = null; cam.frames = []; $('camVideo').srcObject = null;
      $('camTile').classList.add('hidden'); $('camTile').classList.remove('flex');
      $('camBtn').classList.remove('text-rose-300', 'bg-rose-500/20', 'border-rose-400/40');
      localStorage.setItem('jsd-camera', 'off');
      showToast('Live video off.');
    }

    async function askJoshua(text, { card = false, look = false } = {}) {
      stopSpeaking();
      if (!look) cam.lastTalk = Date.now();
      const frames = videoFrames();
      if (look && !frames.length) return;
      // what Vosk heard just now, all its guesses (a typed question, or an old one, has none)
      const heard = !look && heardAlts && Date.now() - heardAlts.at < 5000 ? heardAlts.alts : null;
      heardAlts = null;
      lastAnswer = { q: look ? 'Joshua noticed something' : text, text: '', pending: true };
      if (card) openSmartCard('answer');
      setOrbState('thinking', look ? 'Joshua noticed something...' : undefined);
      const controller = new AbortController();
      replyAbort = controller;
      streamDone = false;
      let musicChanged = false;
      let written = null, silent = false; // silent: his voice failed, so the label follows the text
      helping = null; nowTalking = null; showWho(null);
      try {
        const r = look
          ? await api('look', { frames, voice: true }, 45000, controller.signal)
          : await api('', { messages: [{ role: 'user', content: text }], systemPrompt: '', voice: true, stream: true, ...(heard ? { heard } : {}), ...(frames.length ? { frames } : {}) }, 90000, controller.signal);
        if (look && !r.ok) return;
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw new Error(d.code === 'text_daily_limit' ? (d.error || "Joshua has used up today's free AI messages.")
            : d.code === 'text_provider_limit' ? "Joshua's AI is busy. Try again in a moment."
            : ['text_provider_error', 'empty_text_reply', 'text_upstream', 'text_response'].includes(d.code) ? 'Joshua could not answer just now. Try again.'
            : (d.error || 'Joshua is temporarily unavailable.'));
        }
        const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
            if (!line) continue;
            let ev; try { ev = JSON.parse(line); } catch { continue; }
            if (ev.t === 'text') { lastAnswer.text = lastAnswer.text ? `${lastAnswer.text} ${ev.text}` : ev.text; written = ev.who; if (silent) showWho(written, 'last'); paintAnswer(); }
            else if (ev.t === 'working') { if (!playing) showWho(ev, 'working'); helping = ev; }
            else if (ev.t === 'audio') { audioQueue.push(ev); playNext(); }
            else if (ev.t === 'voice_error') { silent = true; if (!playing && !audioQueue.length) showWho(written, 'last'); showToast(ev.message || 'His voice is unavailable, so Joshua replied in text.'); }
            else if (ev.t === 'done') { lastAnswer.text = ev.reply || lastAnswer.text; musicChanged = !!ev.music; if (ev.alarms) refreshAll().then(() => { syncNativeAlarm(); if (activeCardType !== 'alarms') openSmartCard('alarms'); else renderActiveCard(); }); }
            else if (ev.t === 'error') throw new Error(ev.error || 'Joshua could not reply.');
          }
        }
      } catch (e) {
        if (!controller.signal.aborted && !look) {
          lastAnswer.text = lastAnswer.text || (e.name === 'AbortError' ? 'Joshua took too long to answer. Try again.' : e.message);
          showToast(e.message && e.name !== 'AbortError' ? e.message : 'Joshua took too long to answer.');
        }
      } finally {
        lastAnswer.pending = false;
        streamDone = true;
        if (replyAbort === controller) replyAbort = null;
        paintAnswer();
        if (!playing && !audioQueue.length) { setOrbState('idle'); showWho(nowTalking || (silent ? written : null), 'last'); }
        if (musicChanged) setTimeout(refreshMusic, 800);
        setTimeout(refreshAll, 1500); // he may have changed something
      }
    }
    // Who is talking right now: it changes with each sentence, as that sentence starts playing.
    // Green is the Portal's own model, blue is OpenRouter, amber is Claude, gray is a ready-made line (no AI).
    let helping = null;
    function showWho(who, when) {
      const el = $('modelTag');
      if (!el) return;
      if (when === 'waiting') { if (helping) { who = helping; when = 'working'; } else when = 'last'; } // between "one sec" and the answer
      const [place, color] = { portal: ['Portal', 'text-emerald-300'], openrouter: ['OpenRouter', 'text-sky-300'], claude: ['Anthropic', 'text-amber-300'], none: ['no AI', 'text-slate-400'] }[who && who.where] || [];
      if (!place) { el.textContent = ''; return; }
      el.className = `text-xs font-medium mt-2 ${color}${when === 'last' ? ' opacity-60' : ''}`;
      const name = `${who.model} · ${place}`;
      el.textContent = when === 'working' ? `○ Working on it: ${name}` : when === 'last' ? `Last talking: ${name}` : `● Talking now: ${name}${who.helper ? ` (helped by ${who.helper})` : ''}`;
    }
    function paintAnswer() {
      if (activeCardType !== 'answer') return;
      const el = $('answerText');
      if (el) el.innerHTML = lastAnswer.text ? escapeHtml(lastAnswer.text) : '<span class="text-slate-500">Joshua is thinking…</span>';
    }

    // ---------------------------------------------------------
    // 5. CARDS
    // ---------------------------------------------------------
    function openSmartCard(type) {
      cardShownFor = cardAuto ? CARD_AUTO_MS : CARD_DISPLAY_MS;
      activeCardType = type;
      document.body.classList.add('card-open');
      $('cardOverlay').classList.remove('hidden-overlay');
      renderActiveCard();
      resetCardReturnTimer();
    }
    let cardShownFor = CARD_DISPLAY_MS;
    function resetCardReturnTimer() {
      clearTimeout(cardReturnTimeout);
      cardReturnTimeout = setTimeout(() => closeSmartCard(), cardShownFor);
    }
    function closeSmartCard() {
      clearTimeout(cardReturnTimeout);
      activeCardType = null;
      document.body.classList.remove('card-open');
      $('cardOverlay').classList.add('hidden-overlay');
      if (orbState === 'idle') setOrbState('idle'); // refresh the label; never interrupt listening or talking
    }
    // touching or typing in a card keeps it up while you use it
    $('cardOverlay').addEventListener('pointerdown', (e) => { if (e.target.id === 'cardOverlay') closeSmartCard(); else { cardShownFor = CARD_DISPLAY_MS; resetCardReturnTimer(); } });
    $('cardOverlay').addEventListener('input', () => { cardShownFor = CARD_DISPLAY_MS; resetCardReturnTimer(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeSmartCard(); closeSettingsModal(); } });

    function renderActiveCard() {
      const c = $('popupCardContent');
      const build = {
        weather: buildWeatherCard, music: buildMusicCard, alarms: buildAlarmCard, notes: buildNotesCard,
        reminders: buildRemindersCard, tasks: buildTasksCard, memories: buildMemoriesCard, people: buildPeopleCard,
        code: buildCodeCard, calendar: buildCalendarCard, timer: buildTimerCard, answer: buildAnswerCard,
      }[activeCardType] || buildAnswerCard;
      c.innerHTML = loaded || activeCardType === 'answer' || activeCardType === 'timer' ? build() : '<p class="text-slate-400">Loading…</p>';
    }
    function escapeHtml(value) { return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
    const escapeAttr = escapeHtml;
    const header = (eyebrow, color, title, sub = '') => `<header><span class="text-xs font-semibold uppercase tracking-[0.2em] ${color}">${eyebrow}</span><h2 class="text-4xl sm:text-5xl font-semibold text-white mt-2">${title}</h2>${sub ? `<p class="text-slate-400 mt-2">${sub}</p>` : ''}</header>`;

    // --- WEATHER (Open-Meteo, through Joshua's brain)
    const wxIcon = (code, day = true) => code === 0 || code === 1 ? (day ? '☀️' : '🌙') : code === 2 ? (day ? '⛅' : '☁️') : code === 3 ? '☁️' : code >= 45 && code <= 48 ? '🌫️' : code >= 95 ? '⛈️' : code >= 71 && code <= 77 ? '🌨️' : code >= 51 ? '🌧️' : '🌤️';
    function buildWeatherCard() {
      const w = D.weather;
      if (!w || !w.now) return `<div class="flex flex-col gap-5">${header('Weather', 'text-indigo-300', 'Weather')}<div class="frost-subcard p-5 text-slate-300">The forecast isn't available right now.</div></div>`;
      const hourly = w.hourly.filter((_, i) => i % 3 === 0).slice(0, 6);
      return `
        <div class="flex flex-col gap-5 pr-6">
          <div><span class="text-xs font-semibold uppercase tracking-wider text-indigo-300">Weather</span><h2 class="text-2xl font-bold text-white mt-0.5">${escapeHtml(w.place)}</h2></div>
          <div class="flex flex-wrap items-center justify-between gap-4 frost-subcard p-5">
            <div class="flex items-center gap-4">
              <span class="text-5xl sm:text-6xl font-light text-white tracking-tight">${w.now.temp}°</span>
              <div><p class="text-base font-semibold text-white">${escapeHtml(w.now.text)}</p><p class="text-xs text-slate-400">Feels like ${w.now.feels}° • H: ${w.daily[0]?.hi}° L: ${w.daily[0]?.lo}°</p></div>
            </div>
            <div class="grid grid-cols-3 gap-4 text-center">
              <div><p class="text-[11px] text-slate-400">UV Index</p><p class="text-sm font-semibold text-white mt-0.5">${Math.round(w.now.uv ?? 0)}</p></div>
              <div><p class="text-[11px] text-slate-400">Humidity</p><p class="text-sm font-semibold text-white mt-0.5">${w.now.humidity}%</p></div>
              <div><p class="text-[11px] text-slate-400">Wind</p><p class="text-sm font-semibold text-white mt-0.5">${w.now.wind} mph</p></div>
            </div>
          </div>
          <div class="grid grid-cols-3 sm:grid-cols-6 gap-2.5">
            ${hourly.map((h, i) => `<div class="frost-subcard p-3 flex flex-col items-center gap-1.5"><span class="text-[11px] text-slate-400">${i === 0 ? 'Now' : new Date(h.time).toLocaleTimeString('en-US', { hour: 'numeric', hour12: !use24Hour })}</span><span class="text-lg">${wxIcon(h.code, h.day)}</span><span class="text-sm font-semibold text-white">${h.temp}°</span></div>`).join('')}
          </div>
          <div class="frost-subcard p-4 flex flex-col gap-2.5">
            <span class="text-xs font-semibold uppercase tracking-wider text-slate-400">5-Day Forecast</span>
            ${w.daily.slice(0, 5).map((d, i) => `<div class="flex items-center justify-between text-sm py-1 border-b border-white/[0.05] last:border-0"><span class="w-16 font-medium text-white">${i === 0 ? 'Today' : new Date(d.date + 'T12:00').toLocaleDateString('en-US', { weekday: 'short' })}</span><span class="flex-1 text-xs text-slate-400">${wxIcon(d.code)} ${escapeHtml(d.text)}</span><span class="font-medium text-white">${d.hi}° <span class="text-slate-500 ml-1">${d.lo}°</span></span></div>`).join('')}
          </div>
        </div>`;
    }

    // --- MUSIC (Spotify through Joshua)
    const formatSec = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
    function buildMusicCard() {
      const m = D.music || {};
      const head = `<div class="flex items-center gap-3"><span class="w-10 h-10 rounded-xl bg-emerald-500 flex items-center justify-center text-black text-xl font-black">♫</span><div><span class="text-xs font-semibold uppercase tracking-[0.18em] text-emerald-300">Spotify · ${m.playing ? (m.playing.isPlaying ? 'Now playing' : 'Paused') : 'Music'}</span><h2 class="text-2xl font-bold text-white mt-0.5">Your music</h2></div></div>`;
      if (!m.linked) return `<div class="flex flex-col gap-6">${head}<div class="frost-subcard p-8 text-slate-300">Spotify isn't linked to Joshua right now. Ask him: "link my Spotify".</div></div>`;
      if (!m.playing) return `<div class="flex flex-col gap-6">${head}<div class="frost-subcard p-8 flex flex-col gap-4 text-slate-300"><p>${escapeHtml(m.error || 'Nothing is playing on Spotify right now.')}</p><div class="flex flex-wrap gap-2"><button type="button" onclick="askJoshua('Play some music I like')" class="quick-chip px-4 py-2 rounded-xl text-sm text-white">Play something I like</button><button type="button" onclick="musicControl('play')" class="quick-chip px-4 py-2 rounded-xl text-sm text-white">Resume</button></div></div></div>`;
      const p = m.playing;
      const dur = Math.max(1, Math.round(p.durationMs / 1000)), pos = Math.min(dur, Math.round(p.progressMs / 1000) + musicTick);
      return `
        <div class="flex flex-col gap-6 min-h-full">${head}
          <div class="frost-subcard p-6 sm:p-10 flex flex-col lg:flex-row items-center justify-center gap-8 lg:gap-14 flex-1">
            ${p.art ? `<img src="${escapeAttr(p.art)}" alt="" referrerpolicy="no-referrer" class="w-48 h-48 sm:w-64 sm:h-64 rounded-3xl object-cover shadow-2xl border border-white/15 shrink-0" />` : '<div class="w-48 h-48 sm:w-64 sm:h-64 rounded-3xl bg-gradient-to-br from-indigo-600 via-purple-600 to-sky-500 album-art-animated shadow-2xl border border-white/15 shrink-0"></div>'}
            <div class="flex-1 max-w-xl w-full flex flex-col gap-4 text-center lg:text-left">
              <div><h3 class="text-3xl sm:text-5xl font-bold text-white">${escapeHtml(p.title)}</h3><p class="text-sm text-slate-300 mt-0.5">${escapeHtml(p.artist)}${p.album ? ` • <span class="text-slate-400">${escapeHtml(p.album)}</span>` : ''}</p>${p.device ? `<p class="text-xs text-slate-500 mt-1">On ${escapeHtml(p.device)}</p>` : ''}</div>
              <div class="flex flex-col gap-1.5 mt-1">
                <div class="h-1.5 rounded-full bg-white/10 overflow-hidden"><div id="musicBar" class="h-full bg-emerald-400" style="width:${(pos / dur) * 100}%"></div></div>
                <div class="flex justify-between text-[11px] text-slate-400 font-mono"><span id="musicElapsed">${formatSec(pos)}</span><span>${formatSec(dur)}</span></div>
              </div>
              <div class="flex items-center justify-center lg:justify-start gap-5 pt-2">
                <button type="button" onclick="musicControl('previous')" class="w-10 h-10 rounded-full bg-white/[0.07] hover:bg-white/15 flex items-center justify-center text-white transition" aria-label="Previous"><svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M6 6h2v12H6zm3.5 6l8.5 6V6z"/></svg></button>
                <button type="button" onclick="musicControl('${p.isPlaying ? 'pause' : 'play'}')" class="w-16 h-16 rounded-full bg-emerald-500 hover:bg-emerald-400 flex items-center justify-center text-black shadow-lg transition" aria-label="${p.isPlaying ? 'Pause' : 'Play'}">${p.isPlaying ? '<svg class="w-6 h-6" fill="currentColor" viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>' : '<svg class="w-6 h-6 ml-0.5" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>'}</button>
                <button type="button" onclick="musicControl('next')" class="w-10 h-10 rounded-full bg-white/[0.07] hover:bg-white/15 flex items-center justify-center text-white transition" aria-label="Next"><svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg></button>
              </div>
            </div>
          </div>
          <div class="flex flex-wrap justify-center gap-2"><button type="button" onclick="askJoshua('Turn the music up')" class="quick-chip px-4 py-2 rounded-xl text-sm text-white">Louder</button><button type="button" onclick="askJoshua('Turn the music down')" class="quick-chip px-4 py-2 rounded-xl text-sm text-white">Quieter</button><button type="button" onclick="askJoshua('Shuffle my music')" class="quick-chip px-4 py-2 rounded-xl text-sm text-white">Shuffle</button></div>
        </div>`;
    }
    async function musicControl(action) {
      try {
        const j = await apiJson('spotify-control', { action });
        D.music = { linked: j.linked, playing: j.playing, error: j.error };
        musicTick = 0;
        if (!j.ok && j.error) showToast(j.error);
      } catch (e) { showToast(e.message); }
      updateGlanceWidgets();
      if (activeCardType === 'music') renderActiveCard();
    }

    // --- ALARMS
    function buildAlarmCard() {
      const list = items('alarm').sort((a, b) => (alarmMinutes(alarmTimeOf(a)) ?? 0) - (alarmMinutes(alarmTimeOf(b)) ?? 0));
      const next = nextAlarm();
      return `
        <div class="grid lg:grid-cols-[0.9fr_1.1fr] gap-8 lg:gap-12 min-h-full items-center">
          <section class="flex flex-col gap-6">
            <div><span class="text-xs font-semibold uppercase tracking-wider text-sky-300">Clock</span><h2 class="text-2xl font-bold text-white mt-0.5">Alarms</h2><p class="text-slate-400 mt-2">They wake this display and ring, even with the screen off. Say “stop” or “snooze”.</p></div>
            <div class="frost-subcard p-7 sm:p-9"><p class="text-xs uppercase tracking-widest text-slate-400">Next alarm${next ? ` · ${REPEAT_LABEL[repeatOf(next)]}` : ''}</p><div class="text-6xl sm:text-7xl font-light tracking-tight text-white mt-3">${next ? escapeHtml(alarmTimeOf(next)) : '—'}</div><p class="text-sm text-indigo-200 mt-3">${next ? escapeHtml(next.title || 'Alarm') : 'No alarms on'}</p></div>
            <form onsubmit="addAlarm(event)" class="frost-subcard p-3 flex items-center gap-2"><input id="newAlarmTime" required placeholder="Time, e.g. 6:30 AM" class="flex-1 bg-transparent text-sm text-white placeholder-slate-500 px-2 focus:outline-none"/><input id="newAlarmLabel" placeholder="Label (optional)" class="flex-1 bg-transparent text-sm text-white placeholder-slate-500 px-2 focus:outline-none"/><select id="newAlarmRepeat" class="bg-slate-900/70 border border-white/10 rounded-lg text-xs text-white px-2 py-1.5"><option value="once">Once</option><option value="daily">Every day</option><option value="weekdays">Weekdays</option><option value="weekends">Weekends</option></select><button type="submit" class="px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-xs font-semibold text-white">＋ Add</button></form>
          </section>
          <section class="flex flex-col gap-3"><h3 class="text-xs font-semibold uppercase tracking-[0.18em] text-slate-400 mb-1">Your alarms</h3>${list.length ? list.map((a) => `<div class="frost-subcard px-5 py-4 flex items-center justify-between gap-4"><div><p class="text-2xl font-medium text-white tabular-nums">${escapeHtml(alarmTimeOf(a))}</p><p class="text-sm text-slate-400 mt-1">${escapeHtml(a.title || 'Alarm')} · ${REPEAT_LABEL[repeatOf(a)]}</p></div><div class="flex items-center gap-3"><button type="button" onclick="removeItem('${a.id}')" class="text-xs text-slate-500 hover:text-rose-300">Delete</button><button type="button" role="switch" aria-checked="${!a.done}" aria-label="Turn ${escapeAttr(a.title || 'alarm')} on or off" onclick="toggleDone('${a.id}')" class="w-14 h-8 rounded-full ${!a.done ? 'bg-indigo-500' : 'bg-white/15'} relative transition-colors"><span class="absolute top-1 w-6 h-6 rounded-full bg-white shadow transition-all ${!a.done ? 'left-7' : 'left-1'}"></span></button></div></div>`).join('') : '<div class="frost-subcard p-5 text-sm text-slate-400">No alarms yet.</div>'}</section>
        </div>`;
    }
    function nextAlarm() {
      const nowMin = new Date().getHours() * 60 + new Date().getMinutes();
      const on = items('alarm').filter((a) => !a.done && alarmMinutes(alarmTimeOf(a)) !== null);
      const wait = (a) => { // minutes until it next rings
        const t = alarmMinutes(alarmTimeOf(a));
        for (let d = 0; d < 8; d++) {
          const day = (new Date().getDay() + d) % 7;
          const mins = d * 1440 + t - nowMin;
          if (mins >= 0 && ringsOn(a, day)) return mins;
        }
        return 99999;
      };
      return on.sort((a, b) => wait(a) - wait(b))[0] || null;
    }
    async function addAlarm(e) {
      e.preventDefault();
      const time = normAlarm($('newAlarmTime').value);
      if (!time) { showToast('Use a time like 6:30 AM'); return; }
      const repeat = $('newAlarmRepeat') ? $('newAlarmRepeat').value : 'once';
      try { await addItem('alarm', { title: $('newAlarmLabel').value.trim() || 'Alarm', data: { time, repeat } }); renderActiveCard(); showToast(`Alarm set for ${time}`); } catch (err) { showToast(err.message); }
    }

    // --- NOTES (saved in Joshua's database)
    let noteSaveTimer = null;
    function buildNotesCard() {
      const notes = items('note');
      if (!notes.find((n) => n.id === activeNoteId)) activeNoteId = notes[0]?.id || null;
      const note = notes.find((n) => n.id === activeNoteId);
      return `<div class="grid lg:grid-cols-[300px_1fr] gap-6 min-h-full"><aside class="flex flex-col gap-4"><div><span class="text-xs font-semibold uppercase tracking-[0.2em] text-amber-300">Keep in mind</span><h2 class="text-4xl font-semibold text-white mt-2">Notes</h2></div><button type="button" onclick="newNote()" class="px-4 py-3 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-sm font-semibold text-white text-left">＋ New note</button><div class="flex flex-col gap-2">${notes.map((n) => `<button type="button" onclick="selectNote('${n.id}')" class="frost-subcard p-4 text-left ${n.id === activeNoteId ? 'border-indigo-400/40 bg-indigo-950/30' : ''}"><p class="text-sm font-semibold text-white truncate">${escapeHtml(n.title || 'Untitled')}</p><p class="text-xs text-slate-400 mt-1 line-clamp-2">${escapeHtml(n.body || 'Empty note')}</p></button>`).join('') || '<p class="text-sm text-slate-500">No notes yet.</p>'}</div></aside>${note ? `<section class="frost-subcard p-5 sm:p-8 flex flex-col gap-4 min-h-[55vh]"><input id="noteTitle" value="${escapeAttr(note.title)}" oninput="saveCurrentNote()" placeholder="Note title" class="bg-transparent text-3xl sm:text-4xl font-semibold text-white placeholder-slate-600 focus:outline-none"/><textarea id="noteBody" oninput="saveCurrentNote()" placeholder="Type a note..." class="flex-1 min-h-[40vh] resize-none bg-transparent text-base sm:text-lg leading-relaxed text-slate-200 placeholder-slate-600 focus:outline-none">${escapeHtml(note.body)}</textarea><div class="flex items-center justify-between"><p id="noteStatus" class="text-xs text-slate-500">Saved to Joshua</p><button type="button" onclick="removeItem('${note.id}')" class="text-xs text-slate-500 hover:text-rose-300">Delete note</button></div></section>` : '<section class="frost-subcard p-8 text-slate-400 flex items-center justify-center">Make a note, or say "take a note…"</section>'}</div>`;
    }
    function saveCurrentNote() {
      const t = $('noteTitle'), b = $('noteBody'); if (!t || !b || !activeNoteId) return;
      const id = activeNoteId, fields = { title: t.value, body: b.value };
      D.items = D.items.map((i) => (i.id === id ? { ...i, ...fields } : i));
      const st = $('noteStatus'); if (st) st.textContent = 'Saving…';
      clearTimeout(noteSaveTimer);
      noteSaveTimer = setTimeout(async () => {
        try { await updateItem(id, fields); const s2 = $('noteStatus'); if (s2) s2.textContent = 'Saved to Joshua'; }
        catch { const s2 = $('noteStatus'); if (s2) s2.textContent = "Couldn't save. Will retry when you type again."; }
      }, 700);
    }
    async function newNote() {
      try { const it = await addItem('note', { title: '', body: '' }); activeNoteId = it.id; renderActiveCard(); $('noteTitle')?.focus(); } catch (e) { showToast(e.message); }
    }
    function selectNote(id) { activeNoteId = id; renderActiveCard(); }

    // --- REMINDERS & TASKS
    function buildListCard(title, eyebrow, list, kind) {
      const complete = list.filter((i) => i.done).length;
      const sorted = [...list].sort((a, b) => (a.done - b.done) || byWhen(a, b));
      return `<div class="max-w-5xl mx-auto flex flex-col gap-7"><header class="flex flex-wrap items-end justify-between gap-4"><div><span class="text-xs font-semibold uppercase tracking-[0.2em] text-amber-300">${eyebrow}</span><h2 class="text-4xl sm:text-5xl font-semibold text-white mt-2">${title}</h2><p class="text-slate-400 mt-2">${complete} of ${list.length} complete</p></div></header>
        <form onsubmit="addListItem(event, '${kind}')" class="frost-subcard p-3 flex items-center gap-2"><input id="newListItem" required placeholder="${kind === 'task' ? 'Add a task…' : 'Remind me to… (e.g. call mom tomorrow at 5pm)'}" class="flex-1 bg-transparent text-sm text-white placeholder-slate-500 px-2 focus:outline-none"/><button type="submit" class="px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-xs font-semibold text-white">＋ Add</button></form>
        <div class="grid lg:grid-cols-2 gap-3">${sorted.map((it) => `<div class="frost-subcard p-5 sm:p-6 flex items-center gap-4 hover:border-indigo-400/30"><button type="button" onclick="toggleDone('${it.id}')" aria-label="Mark done" class="w-7 h-7 rounded-full border ${it.done ? 'bg-emerald-500 border-emerald-400 text-white' : 'border-white/25 text-transparent'} flex items-center justify-center shrink-0">✓</button><span class="min-w-0 flex-1"><span class="block text-lg font-medium ${it.done ? 'text-slate-500 line-through' : 'text-white'}">${escapeHtml(it.title)}</span><span class="block text-sm text-slate-400 mt-1">${kind === 'task' ? (it.when_at ? fmtWhen(it.when_at) : 'Added ' + fmtWhen(it.created_at).toLowerCase()) : fmtWhen(it.when_at)}</span></span><button type="button" onclick="removeItem('${it.id}')" class="text-xs text-slate-500 hover:text-rose-300">Delete</button></div>`).join('') || `<div class="frost-subcard p-5 text-sm text-slate-400">Nothing here yet.</div>`}</div></div>`;
    }
    const buildRemindersCard = () => buildListCard('Reminders', 'A little nudge, right on time', items('reminder'), 'reminder');
    const buildTasksCard = () => buildListCard('Tasks', 'Your day, in focus', items('task'), 'task');
    async function toggleDone(id) {
      const it = D.items.find((i) => i.id === id); if (!it) return;
      try { await updateItem(id, { done: !it.done }); renderActiveCard(); } catch (e) { showToast(e.message); }
    }
    async function removeItem(id) {
      try { await deleteItem(id); if (activeNoteId === id) activeNoteId = null; renderActiveCard(); } catch (e) { showToast(e.message); }
    }
    async function addListItem(e, kind) {
      e.preventDefault();
      const raw = $('newListItem').value.trim(); if (!raw) return;
      try {
        if (kind === 'reminder') { const w = parseWhen(raw); await addItem('reminder', { title: w.rest.replace(/^(remind me\s+)?to\s+/i, ''), when_at: w.date ? w.date.toISOString() : null }); }
        else await addItem('task', { title: raw });
        renderActiveCard();
      } catch (err) { showToast(err.message); }
    }

    // --- MEMORIES & PEOPLE (Joshua's own)
    const memIcon = (k) => ({ core: '✦', fact: '◆', long_term: '⌂', episodic: '◷', open_thread: '…', daily: '☼', emotion: '♡', life_context: '❖' }[k] || '✦');
    function buildMemoriesCard() {
      return `<div class="max-w-5xl mx-auto flex flex-col gap-7">${header('Things worth keeping', 'text-violet-300', 'Core memories', `The moments and facts Joshua keeps closest. Ask him to remember or forget anything.`)}<div class="grid md:grid-cols-2 xl:grid-cols-3 gap-4">${D.memories.map((m) => `<article class="frost-subcard p-6 sm:p-7 min-h-48 flex flex-col"><span class="w-11 h-11 rounded-2xl bg-violet-400/10 border border-violet-300/15 flex items-center justify-center text-xl text-violet-200">${memIcon(m.kind)}</span><p class="text-base leading-relaxed text-slate-200 mt-5 flex-1">${escapeHtml(m.text)}</p><p class="text-xs uppercase tracking-wider text-slate-500 mt-5">${escapeHtml(String(m.kind).replace('_', ' '))}${m.pinned ? ' · pinned' : ''} · ${new Date(m.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</p></article>`).join('') || '<p class="text-slate-400">No core memories yet.</p>'}</div></div>`;
    }
    const PEOPLE_COLORS = ['from-violet-500 to-fuchsia-500', 'from-sky-500 to-indigo-500', 'from-emerald-500 to-teal-500', 'from-amber-500 to-rose-500', 'from-cyan-500 to-blue-600'];
    function buildPeopleCard() {
      return `<div class="max-w-5xl mx-auto flex flex-col gap-7">${header('Your circle', 'text-sky-300', 'People', 'The people Joshua knows about.')}<div class="grid md:grid-cols-2 xl:grid-cols-3 gap-4">${D.people.map((p, i) => `<article class="frost-subcard p-6 sm:p-7 flex flex-col"><div class="flex items-center gap-4"><div class="w-16 h-16 rounded-full bg-gradient-to-br ${PEOPLE_COLORS[i % PEOPLE_COLORS.length]} flex items-center justify-center text-xl font-semibold text-white shadow-lg">${escapeHtml((p.name || '?').trim()[0] || '?')}</div><div class="min-w-0"><h3 class="text-xl font-semibold text-white truncate">${escapeHtml(p.name)}</h3><p class="text-sm text-slate-400">${escapeHtml(p.relationship || '')}</p></div></div><p class="text-sm text-slate-300 mt-6 line-clamp-4">${escapeHtml(p.summary || '')}</p><button type="button" onclick="askJoshua(${escapeAttr(JSON.stringify('What do you know about ' + p.name + '?'))})" class="quick-chip mt-6 py-2.5 rounded-xl text-sm font-medium text-white">Ask Joshua about ${escapeHtml(p.name.split(' ')[0])}</button></article>`).join('') || '<p class="text-slate-400">Joshua hasn\'t saved anyone yet.</p>'}</div></div>`;
    }

    // --- CODE: Joshua's changes to his own code
    const codeBadge = (s) => ({ live: 'bg-emerald-400/10 text-emerald-300', failed: 'bg-rose-400/10 text-rose-300', reverted: 'bg-amber-400/10 text-amber-300' }[s] || 'bg-sky-400/10 text-sky-300');
    function buildCodeCard() {
      return `<div class="flex flex-col gap-5 min-h-full"><header class="flex flex-wrap items-end justify-between gap-4"><div><span class="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-300">Workspace</span><h2 class="text-4xl sm:text-5xl font-semibold text-white mt-2">Joshua's code</h2><p class="text-slate-400 mt-2">Ask Joshua to change himself. The Portal builds and tests each change before it goes live.</p></div></header>
        ${D.selfEdit ? `<form onsubmit="requestCodeChange(event)" class="frost-subcard p-3 flex flex-col sm:flex-row gap-2"><textarea id="codeRequest" required rows="2" placeholder="Describe the change, e.g. “add a goodnight button that dims the screen”" class="flex-1 resize-none bg-transparent font-mono text-sm text-emerald-100 placeholder-slate-500 px-2 py-1 focus:outline-none"></textarea><button type="submit" class="px-5 py-2.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-sm font-semibold text-white self-end">Ask Joshua</button></form>` : '<div class="frost-subcard p-4 text-sm text-slate-400">Self-editing is off: Joshua needs a GitHub token on the Portal.</div>'}
        <div class="flex flex-col gap-3">${D.code.map((c) => `<article class="frost-subcard p-5 flex flex-col gap-2"><div class="flex items-center justify-between gap-3"><p class="text-white font-medium">${escapeHtml(c.request)}</p><span class="shrink-0 px-3 py-1 rounded-full text-xs ${codeBadge(c.status)}">${escapeHtml(c.status)}</span></div>${c.summary ? `<p class="text-sm text-slate-300">${escapeHtml(c.summary)}</p>` : ''}${c.error && c.status !== 'live' ? `<p class="text-xs text-rose-300/80 font-mono">${escapeHtml(String(c.error).slice(0, 240))}</p>` : ''}<p class="text-xs text-slate-500">${escapeHtml(c.target)} · ${fmtWhen(c.created_at)}</p></article>`).join('') || '<p class="text-slate-400">No code changes yet.</p>'}</div></div>`;
    }
    function requestCodeChange(e) {
      e.preventDefault();
      const t = $('codeRequest').value.trim(); if (!t) return;
      askJoshua(`Change your code: ${t}`);
    }

    // --- CALENDAR
    function buildCalendarCard() {
      const now = Date.now();
      const evs = items('event').filter((e) => e.when_at && new Date(e.when_at).getTime() > now - 3 * 3600e3).sort(byWhen);
      return `
        <div class="flex flex-col gap-5">
          <div><span class="text-xs font-semibold uppercase tracking-wider text-indigo-300">Schedule</span><h2 class="text-2xl font-bold text-white mt-0.5">Your calendar</h2></div>
          <div class="flex flex-col gap-3">
            ${evs.map((ev, idx) => `<div class="frost-subcard p-4 flex items-center justify-between gap-3 ${idx === 0 ? 'border-indigo-400/35 bg-indigo-950/30' : ''}"><div class="flex items-center gap-3.5"><div class="w-1 h-10 rounded-full ${idx === 0 ? 'bg-indigo-400' : 'bg-slate-600'}"></div><div><h4 class="text-sm font-semibold text-white">${escapeHtml(ev.title)}</h4><p class="text-xs text-slate-400 mt-0.5">${fmtWhen(ev.when_at)}${ev.body ? ' • ' + escapeHtml(ev.body) : ''}</p></div></div><div class="flex items-center gap-3">${idx === 0 ? '<span class="px-2.5 py-1 rounded-full text-[10px] font-semibold uppercase bg-indigo-500/25 text-indigo-200">Up Next</span>' : ''}<button type="button" onclick="removeItem('${ev.id}')" class="text-xs text-slate-500 hover:text-rose-300">Delete</button></div></div>`).join('') || '<div class="frost-subcard p-5 text-sm text-slate-400">Nothing coming up.</div>'}
          </div>
          <form onsubmit="addQuickEvent(event)" class="frost-subcard p-3 flex items-center gap-2">
            <input id="quickEventTitle" type="text" required placeholder="Add an event, e.g. “Dentist tomorrow at 3pm”" class="flex-1 bg-transparent text-sm text-white placeholder-slate-500 px-2 focus:outline-none" />
            <button type="submit" class="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white transition">Add</button>
          </form>
        </div>`;
    }
    async function addQuickEvent(e) {
      e.preventDefault();
      const w = parseWhen($('quickEventTitle').value.trim());
      if (!w.date) { showToast('Add a day or time, like "tomorrow at 3pm"'); return; }
      try { const it = await addItem('event', { title: w.rest || 'Event', when_at: w.date.toISOString() }); renderActiveCard(); showToast(`Added "${it.title}"`); } catch (err) { showToast(err.message); }
    }

    // --- TIMER
    function timerLeft() { return timer.running ? Math.max(0, Math.round((timer.endsAt - Date.now()) / 1000)) : timer.remaining; }
    function saveTimer() { store.set('timer', timer); }
    function humanDur(sec) {
      const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = sec % 60;
      const part = (n, w) => (n ? `${n} ${w}${n === 1 ? '' : 's'}` : '');
      return [part(h, 'hour'), part(m, 'minute'), part(x, 'second')].filter(Boolean).join(' ') || '0 seconds';
    }
    function startTimer(seconds) { timer = { total: seconds, remaining: seconds, endsAt: Date.now() + seconds * 1000, running: true }; saveTimer(); showToast(`Timer set for ${humanDur(seconds)}.`); }
    function buildTimerCard() {
      const left = timerLeft();
      const pct = timer.total > 0 ? left / timer.total : 0;
      const circumference = 2 * Math.PI * 62;
      const mins = String(Math.floor(left / 60)).padStart(2, '0'), secs = String(left % 60).padStart(2, '0');
      return `
        <div class="flex flex-col gap-5">
          <div><span class="text-xs font-semibold uppercase tracking-wider text-sky-300">Clock</span><h2 class="text-2xl font-bold text-white mt-0.5">Countdown timer</h2></div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-5 items-center">
            <div class="frost-subcard p-5 flex flex-col items-center gap-4">
              <div class="relative w-52 h-52 sm:w-60 sm:h-60 flex items-center justify-center">
                <svg class="w-full h-full -rotate-90" viewBox="0 0 140 140"><circle cx="70" cy="70" r="62" fill="none" stroke="rgba(255,255,255,0.08)" stroke-width="8" /><circle id="timerCircle" cx="70" cy="70" r="62" fill="none" stroke="#818cf8" stroke-width="8" stroke-linecap="round" stroke-dasharray="${circumference}" stroke-dashoffset="${circumference * (1 - pct)}" style="transition: stroke-dashoffset 0.5s linear;" /></svg>
                <span id="timerDisplay" class="absolute text-5xl font-semibold text-white tabular-nums">${mins}:${secs}</span>
              </div>
              <div class="flex items-center gap-2">
                <button type="button" onclick="toggleTimer()" class="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white transition">${timer.running ? 'Pause' : 'Start'}</button>
                <button type="button" onclick="addOneMinTimer()" class="px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-medium text-white transition">+1m</button>
                <button type="button" onclick="resetTimer()" class="px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-medium text-slate-300 transition">Reset</button>
              </div>
            </div>
            <div class="frost-subcard p-6 flex flex-col justify-center gap-3 text-center"><p class="text-xs uppercase tracking-[0.18em] text-slate-400">Timer status</p><p class="text-2xl font-semibold text-white">${timer.running ? 'Running' : left === 0 ? 'Done' : 'Paused'}</p><p class="text-sm text-slate-400">A chime plays on this display when time is up.</p><div class="flex justify-center gap-2 mt-2"><button type="button" onclick="setTimerPreset(5)" class="quick-chip px-4 py-2 rounded-xl text-xs text-white">5 min</button><button type="button" onclick="setTimerPreset(10)" class="quick-chip px-4 py-2 rounded-xl text-xs text-white">10 min</button><button type="button" onclick="setTimerPreset(25)" class="quick-chip px-4 py-2 rounded-xl text-xs text-white">25 min</button></div></div>
          </div>
        </div>`;
    }
    function setTimerPreset(minutes) { startTimer(minutes * 60); renderActiveCard(); }
    function toggleTimer() {
      if (timer.running) { timer.remaining = timerLeft(); timer.running = false; }
      else { if (timer.remaining <= 0) timer.remaining = timer.total; timer.endsAt = Date.now() + timer.remaining * 1000; timer.running = true; }
      saveTimer(); renderActiveCard();
    }
    function addOneMinTimer() {
      timer.total += 60;
      if (timer.running) timer.endsAt += 60000; else timer.remaining += 60;
      saveTimer(); renderActiveCard();
    }
    function resetTimer() { timer.running = false; timer.remaining = timer.total; saveTimer(); renderActiveCard(); }

    // --- ANSWER / BRIEFING: Joshua's own reply
    function buildAnswerCard() {
      return `
        <div class="max-w-4xl mx-auto flex flex-col gap-5">
          <div><span class="text-xs font-semibold uppercase tracking-wider text-purple-300">Joshua</span><h2 class="text-xl font-bold text-white mt-1">“${escapeHtml(lastAnswer.q)}”</h2></div>
          <div id="answerText" class="frost-subcard p-6 text-lg sm:text-xl text-slate-100 leading-relaxed whitespace-pre-wrap">${lastAnswer.text ? escapeHtml(lastAnswer.text) : '<span class="text-slate-500">Joshua is thinking…</span>'}</div>
          <div class="flex flex-wrap gap-2">
            <button type="button" onclick="openSmartCard('weather')" class="quick-chip px-3.5 py-1.5 rounded-full text-xs font-medium text-slate-200">Weather</button>
            <button type="button" onclick="openSmartCard('calendar')" class="quick-chip px-3.5 py-1.5 rounded-full text-xs font-medium text-slate-200">Calendar</button>
            <button type="button" onclick="openSmartCard('tasks')" class="quick-chip px-3.5 py-1.5 rounded-full text-xs font-medium text-slate-200">Tasks</button>
          </div>
        </div>`;
    }

    // ---------------------------------------------------------
    // 6. CLOCK, GLANCES, ALERTS
    // ---------------------------------------------------------
    function updateClock() {
      const now = new Date();
      let h = now.getHours();
      const m = String(now.getMinutes()).padStart(2, '0');
      $('clockTime').textContent = use24Hour ? `${String(h).padStart(2, '0')}:${m}` : `${h % 12 || 12}:${m}`;
      $('clockDate').textContent = now.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
      const na = $('nextAlarmLine');
      if (na) {
        const at = nextRingAt();
        if (at && at - now.getTime() < 24 * 3600e3) {
          const d = new Date(at), tomorrow = d.getDate() !== now.getDate();
          na.textContent = `⏰ ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}${tomorrow ? ' tomorrow' : ''}`;
          na.classList.remove('hidden');
        } else na.classList.add('hidden');
      }
    }
    function updateGlanceWidgets() {
      const w = D.weather;
      if (w && w.now) {
        $('glanceWxPlace').textContent = w.place;
        $('glanceWxTemp').textContent = `${w.now.temp}°`;
        $('glanceWxText').textContent = w.now.text;
        $('glanceWxIcon').textContent = wxIcon(w.now.code, w.now.day);
        $('glanceWxHiLo').textContent = `H: ${w.daily[0]?.hi}°  L: ${w.daily[0]?.lo}°`;
      }
      const now = Date.now();
      const next = items('event').filter((e) => e.when_at && new Date(e.when_at).getTime() > now - 30 * 60e3).sort(byWhen)[0];
      $('glanceNextWhen').textContent = next ? fmtWhen(next.when_at) : '';
      $('glanceNextTitle').textContent = next ? next.title : (loaded ? 'Nothing scheduled' : 'Loading…');
      $('glanceNextSub').textContent = next ? (next.body || 'Tap to see your calendar') : 'Tap to add an event';
      const open = items('task').filter((t) => !t.done).length;
      const dueRem = items('reminder').filter((r) => !r.done).length;
      $('glanceTasksCount').textContent = String(open);
      $('glanceTasksSub').textContent = `${open === 1 ? 'task' : 'tasks'} · ${dueRem} reminder${dueRem === 1 ? '' : 's'}`;
      const p = D.music && D.music.playing;
      $('glanceTrackName').textContent = p ? p.title : (D.music && D.music.linked ? 'Nothing playing' : 'Spotify');
      $('glanceTrackArtist').textContent = p ? p.artist : (D.music && D.music.linked ? 'Tap for music' : 'Not linked');
      $('glanceMusicStatus').textContent = p ? (p.isPlaying ? 'Playing' : 'Paused') : '—';
    }

    // Chime (no files needed)
    let audioCtx = null;
    function chime(times = 3) {
      try {
        audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
        for (let i = 0; i < times; i++) {
          [880, 1320].forEach((f, j) => {
            const o = audioCtx.createOscillator(), g = audioCtx.createGain();
            o.frequency.value = f; o.type = 'sine';
            const t = audioCtx.currentTime + i * 0.9 + j * 0.18;
            g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.35, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
            o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + 0.65);
          });
        }
      } catch {}
    }
    document.addEventListener('pointerdown', () => { try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch {} }, { once: true });

    let ringing = null, ringTimer = null;
    function ringsOn(a, day) { const r = repeatOf(a); return r === 'weekdays' ? day >= 1 && day <= 5 : r === 'weekends' ? day === 0 || day === 6 : true; }
    const SNOOZE_MIN = 9;
    function ring(title, sub, kind = 'other') {
      stopSpeaking(); endConvo();
      ringing = { title, sub, kind };
      $('ringTitle').textContent = title; $('ringSub').textContent = sub || '';
      const sn = $('ringSnooze'); if (sn) sn.classList.toggle('hidden', kind !== 'alarm');
      const hint = $('ringHint'); if (hint) hint.textContent = kind === 'alarm' ? 'Say “stop” or “snooze”' : 'Say “stop”';
      scheduleStandby();
      $('ringOverlay').classList.remove('hidden'); $('ringOverlay').classList.add('flex');
      clearInterval(ringTimer);
      if (kind === 'alarm') {
        // an alarm: beep-beep-beep that starts gentle and gets louder over the first minute, with the volume turned up
        try { window.JoshuaNative && window.JoshuaNative.alarmVolume && window.JoshuaNative.alarmVolume(true); } catch {}
        let n = 0;
        const beat = () => alarmBeeps(Math.min(0.55, 0.06 + n++ * 0.012));
        beat(); ringTimer = setInterval(beat, 1500);
      } else { chime(3); ringTimer = setInterval(() => chime(3), 4000); }
      const me = ringing;
      setTimeout(() => { if (ringing === me) stopRing(); }, (kind === 'alarm' ? 10 : 5) * 60e3);
    }
    function alarmBeeps(level) {
      try {
        audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') audioCtx.resume();
        for (let i = 0; i < 4; i++) {
          const o = audioCtx.createOscillator(), g = audioCtx.createGain();
          o.type = 'square'; o.frequency.value = 1046;
          const t = audioCtx.currentTime + i * 0.16;
          g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(level, t + 0.01);
          g.gain.setValueAtTime(level, t + 0.08); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.1);
          o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + 0.12);
        }
      } catch {}
    }
    // after you turn off a morning alarm, Joshua says good morning: the weather and what's on today
    function morningBriefing() {
      const now = new Date();
      const name = 'Chris';
      const bits = [`Good morning, ${name}. It's ${now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.`];
      const w = D.weather;
      if (w && w.now) {
        const d0 = w.daily && w.daily[0];
        bits.push(`It's ${w.now.temp} degrees${w.now.text ? ` and ${w.now.text.toLowerCase()}` : ''} right now${d0 ? `, with a high of ${d0.hi}` : ''}.`);
      }
      const end = new Date(now); end.setHours(23, 59, 59, 999);
      const today = items('event').filter((e) => e.when_at && new Date(e.when_at) >= now && new Date(e.when_at) <= end)
        .sort((a, b) => new Date(a.when_at) - new Date(b.when_at));
      if (today.length) bits.push(`Today you've got ${today.slice(0, 3).map((e) => `${e.title} at ${new Date(e.when_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`).join(', ')}${today.length > 3 ? `, and ${today.length - 3} more` : ''}.`);
      else bits.push('Nothing on your calendar today.');
      const open = items('task').filter((t) => !t.done).length;
      if (open) bits.push(`You have ${open} task${open === 1 ? '' : 's'} on your list.`);
      sayLine(bits.join(' '));
    }
    function dropSnoozeFor(id) {
      const sz = store.get('snooze', null);
      if (sz && sz.id === id) { store.set('snooze', null); try { syncNativeAlarm(); } catch {} }
    }
    // a snooze only counts while its alarm still exists and is on (Joshua or another screen may have deleted it)
    function liveSnooze() {
      const sz = store.get('snooze', null);
      if (!sz) return null;
      const a = sz.id && items('alarm').find((x) => x.id === sz.id);
      if (!a || (a.done && repeatOf(a) !== 'once')) { store.set('snooze', null); return null; }
      return sz;
    }
    function snoozeRing() {
      if (!ringing) return;
      const r = ringing; stopRing(true);
      const at = Date.now() + SNOOZE_MIN * 60e3;
      store.set('snooze', { at, title: r.title, sub: r.sub, id: r.id || null });
      showToast(`Snoozed for ${SNOOZE_MIN} minutes`);
    }
    window.snoozeRing = snoozeRing;
    function stopRing(snoozing = false) {
      const was = ringing;
      ringing = null; clearInterval(ringTimer);
      $('ringOverlay').classList.add('hidden'); $('ringOverlay').classList.remove('flex');
      try { window.JoshuaNative && window.JoshuaNative.alarmVolume && window.JoshuaNative.alarmVolume(false); } catch {}
      if (was && was.kind === 'alarm' && !snoozing && new Date().getHours() >= 4 && new Date().getHours() < 12) setTimeout(morningBriefing, 600);
    }
    // the app wakes the Portal 30 seconds before the next alarm (or snooze), even with the screen off
    function nextRingAt() {
      const now = Date.now();
      let best = Infinity;
      for (const a of items('alarm')) {
        if (a.done) continue;
        const mins = alarmMinutes(alarmTimeOf(a)); if (mins === null) continue;
        for (let d = 0; d < 8; d++) {
          const t = new Date(); t.setDate(t.getDate() + d); t.setHours(Math.floor(mins / 60), mins % 60, 0, 0);
          if (t.getTime() > now && ringsOn(a, t.getDay())) { best = Math.min(best, t.getTime()); break; }
        }
      }
      const sz = liveSnooze();
      if (sz && sz.at > now) best = Math.min(best, sz.at);
      return best === Infinity ? 0 : best;
    }
    let nativeAlarmAt = -1;
    function syncNativeAlarm() {
      if (!(window.JoshuaNative && window.JoshuaNative.setNextAlarm)) return;
      const at = nextRingAt(); const wakeAt = at ? at - 30000 : 0;
      if (wakeAt === nativeAlarmAt) return;
      nativeAlarmAt = wakeAt;
      try { window.JoshuaNative.setNextAlarm(wakeAt); } catch {}
    }
    const fired = new Set(store.get('fired', []));
    function checkAlerts() {
      const now = new Date();
      const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()} ${now.getHours()}:${now.getMinutes()}`;
      for (const a of items('alarm')) {
        if (a.done) continue;
        const mins = alarmMinutes(alarmTimeOf(a));
        const key = `alarm:${a.id}:${minuteKey}`;
        if (mins === now.getHours() * 60 + now.getMinutes() && ringsOn(a, now.getDay()) && !fired.has(key)) {
          fired.add(key); ring(alarmTimeOf(a), a.title || 'Alarm', 'alarm'); if (ringing) ringing.id = a.id;
          if (repeatOf(a) === 'once') updateItem(a.id, { done: true }).catch(() => {}); // a one-time alarm turns itself off
        }
      }
      for (const r of items('reminder')) {
        if (r.done || !r.when_at) continue;
        const key = `rem:${r.id}:${r.when_at}`;
        const due = new Date(r.when_at).getTime();
        if (due <= now.getTime() && now.getTime() - due < 6 * 3600e3 && !fired.has(key)) { fired.add(key); ring('Reminder', r.title); }
      }
      const sz = liveSnooze();
      if (sz && sz.at <= now.getTime() && !ringing) { store.set('snooze', null); ring(sz.title, `${sz.sub || 'Alarm'} (snoozed)`, 'alarm'); if (ringing) ringing.id = sz.id; }
      store.set('fired', [...fired].slice(-200));
      syncNativeAlarm();
    }

    // 1-second heartbeat
    let lastMinute = -1;
    setInterval(() => {
      updateClock();
      if (D.music && D.music.playing && D.music.playing.isPlaying) {
        musicTick++;
        if (activeCardType === 'music') {
          const p = D.music.playing, dur = Math.max(1, Math.round(p.durationMs / 1000)), pos = Math.min(dur, Math.round(p.progressMs / 1000) + musicTick);
          if ($('musicElapsed')) $('musicElapsed').textContent = formatSec(pos);
          if ($('musicBar')) $('musicBar').style.width = `${(pos / dur) * 100}%`;
          if (pos >= dur) refreshMusic();
        }
      }
      if (timer.running) {
        const left = timerLeft();
        if (left <= 0) { timer.running = false; timer.remaining = 0; saveTimer(); ring("Time's up", `Your ${formatSec(timer.total)} timer is done`); if (activeCardType === 'timer') renderActiveCard(); }
        else if (activeCardType === 'timer') {
          if ($('timerDisplay')) $('timerDisplay').textContent = `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;
          const circ = 2 * Math.PI * 62;
          if ($('timerCircle')) $('timerCircle').setAttribute('stroke-dashoffset', circ * (1 - left / timer.total));
        }
      }
      const m = new Date().getMinutes();
      if (m !== lastMinute) { lastMinute = m; if (loaded) checkAlerts(); }
    }, 1000);

    // ---------------------------------------------------------
    // 7. SETTINGS & TOAST
    // ---------------------------------------------------------
    function openSettingsModal() { $('settingsModal').classList.remove('hidden'); $('settingsModal').classList.add('flex'); }
    function closeSettingsModal() { $('settingsModal').classList.add('hidden'); $('settingsModal').classList.remove('flex'); }
    function paintClockToggle() {
      $('clockToggleBtn').classList.toggle('bg-indigo-500', use24Hour); $('clockToggleBtn').classList.toggle('bg-white/15', !use24Hour);
      $('clockToggleKnob').classList.toggle('translate-x-6', use24Hour); $('clockToggleKnob').classList.toggle('translate-x-0.5', !use24Hour);
    }
    function toggleClockFormat() { use24Hour = !use24Hour; store.set('use24', use24Hour); paintClockToggle(); updateClock(); updateGlanceWidgets(); }
    function updateFrostDarkness(val) {
      document.documentElement.style.setProperty('--frost-alpha', (val / 100).toFixed(2));
      $('frostOpacityLabel').textContent = `${val}%`;
      store.set('frost', Number(val));
    }
    function saveSettings() {
      const name = $('settingsNameInput').value.trim();
      if (name) { $('aiBrandName').textContent = name; store.set('name', name); }
      closeSettingsModal(); showToast('Display settings updated');
    }
    function showToast(msg) {
      if (cardAuto) lastConfirm = msg; // a command's confirmation is also what Joshua says
      const t = $('toast');
      $('toastMsg').textContent = msg;
      t.classList.remove('opacity-0', '-translate-y-2'); t.classList.add('opacity-100', 'translate-y-0');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { t.classList.add('opacity-0', '-translate-y-2'); t.classList.remove('opacity-100', 'translate-y-0'); }, 3200);
    }
    function setConnected(ok) {
      $('connDot').className = `w-3.5 h-3.5 ${ok ? 'text-emerald-400' : 'text-amber-400'}`;
      $('connLabel').textContent = ok ? 'Connected' : 'Reconnecting';
    }

    // ---------------------------------------------------------
    // 8. START (after sign-in)
    // ---------------------------------------------------------
    (function restoreSettings() {
      const name = store.get('name', ''); if (name) { $('aiBrandName').textContent = name; $('settingsNameInput').value = name; }
      const frost = store.get('frost', 87); $('frostSlider').value = frost; updateFrostDarkness(frost);
      paintClockToggle(); updateClock();
    })();
    animateOrbs();
    window.joshuaClearLocalCopy = () => { try { Object.keys(localStorage).filter((k) => k.startsWith('jsd-')).forEach((k) => localStorage.removeItem(k)); } catch {} };

    // ---------------------------------------------------------
    // WAKE WORD: when you're not talking with him, Joshua only listens for his name.
    // Say "Joshua" (or "Joshua, what's the weather?") to start; the conversation then runs
    // hands-free until you say "stop listening" or go quiet, and he waits for his name again.
    // Chrome hears the name itself; the Portal app sends each short burst of speech to the
    // Portal's own Whisper (offline) and only acts when it hears "Joshua".
    // ---------------------------------------------------------
    let wakeOn = localStorage.getItem('jsd-wake') !== 'off';
    let wake = null; // the standby listener: { stop() }
    let standbyTimer = null;
    const WAKE_RE = /\b(?:hey|hi|ok|okay)?[\s,]*(?:joshua|josh\s?ua|joshwa|jashua|josua|joshuah|joshua's)\b[\s,.!?:;-]*/i;
    const STOP_RE = /^(?:please\s+)?(?:stop listening|stop|go to sleep|sleep|goodbye|good ?bye|bye|good night|never ?mind|that'?s all|that is all|that'?s it|thanks,? that'?s all|we'?re done|i'?m done)(?:,?\s*(?:joshua|thanks|thank you))?$/i;
    // "Stop listening.", "Okay, stop listening", "go to sleep Joshua"... Whisper adds punctuation and sometimes
    // hears "stop listening" as "start listening" (which never makes sense mid-conversation anyway).
    function isStop(text) {
      const t = String(text).toLowerCase().replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim()
        .replace(/^(?:(?:ok(?:ay)?|alright|all right|thanks|thank you|cool|great|perfect|got it|hey|joshua)\s+)+/, '').trim();
      if (STOP_RE.test(t)) return true;
      const short = t.split(' ').length <= 6;
      return short && /\b(?:stop|start|stopped|top|stops) listening\b|\bgo to sleep\b|\bthat'?s all\b|\bwe'?re done\b/.test(t);
    }
    function wakeLabel() { if (orbState === 'idle' && !convoActive) $('orbPromptLabel').textContent = 'Say “Joshua” to talk, or tap the orb.'; }
    function scheduleStandby() {
      clearTimeout(standbyTimer);
      if (!wakeOn) return;
      standbyTimer = setTimeout(() => {
        const waiting = orbState === 'idle' && !convoActive && !playing && !replyAbort;
        if (wakeOn && !wake && (waiting || orbState === 'speaking' || ringing) && !rec && !recognition && !document.hidden) startStandby();
      }, 700);
    }
    function stopStandby() {
      clearTimeout(standbyTimer);
      if (wake) { const w = wake; wake = null; w.stop(); }
    }
    document.addEventListener('visibilitychange', () => { if (document.hidden) stopStandby(); else scheduleStandby(); });
    window.toggleWake = () => {
      wakeOn = !wakeOn; localStorage.setItem('jsd-wake', wakeOn ? 'on' : 'off');
      if (wakeOn) scheduleStandby(); else stopStandby();
      if (orbState === 'idle') setOrbState('idle');
      showToast(wakeOn ? 'Say “Joshua” to talk to him.' : 'Wake word off. Tap the orb to talk.');
    };
    function wakeChime() {
      try {
        audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
        [660, 990].forEach((f, j) => {
          const o = audioCtx.createOscillator(), g = audioCtx.createGain();
          o.frequency.value = f; o.type = 'sine';
          const t = audioCtx.currentTime + j * 0.09;
          g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.18, t + 0.015); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
          o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + 0.25);
        });
      } catch {}
    }
    // He heard his name: anything said after it is the first question; otherwise he listens for one.
    function wakeHeard(text) {
      const m = WAKE_RE.exec(text);
      if (!m) return false;
      stopStandby();
      convoActive = true;
      if (playing || orbState === 'speaking' || replyAbort) stopSpeaking(); // he was talking: you cut in
      wakeChime();
      const rest = text.slice(m.index + m[0].length).replace(/^[\s,.!?:;-]+/, '').trim();
      if (/[a-z]{2,}/i.test(rest)) submitQuery(rest); else startVoiceRecognition();
      return true;
    }
    // "stop", "snooze", "okay I'm up"... while something rings
    function ringWords(t) {
      const x = String(t).toLowerCase();
      if (/\bsnooze\b|\bfive more minutes\b|\b(?:9|nine|10|ten) more minutes\b/.test(x)) { snoozeRing(); return true; }
      if (/\b(stop|off|dismiss|okay|ok|i'?m up|i'?m awake|enough|quiet|cancel)\b/.test(x)) { stopRing(); return true; }
      return false;
    }
    function startStandby() {
      if (VOSK) return; // Vosk is always listening for his name
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (SR && !window.JoshuaNative) standbyWebSpeech(SR);
      else if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) standbyWhisper();
    }
    function standbyWebSpeech(SR) {
      let r;
      try { r = new SR(); } catch { return; }
      r.lang = 'en-US'; r.continuous = true; r.interimResults = true;
      let over = false;
      const me = { stop() { over = true; try { r.abort(); } catch {} } };
      wake = me;
      r.onresult = (ev) => {
        if (over) return;
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const res = ev.results[i];
          if (!res.isFinal) continue; // wait for the whole phrase, so "Joshua, what's the weather?" comes through in one piece
          const t = res[0].transcript;
          if (ringing && ringWords(t)) { over = true; if (wake === me) wake = null; try { r.abort(); } catch {} scheduleStandby(); return; }
          if (WAKE_RE.test(t)) { over = true; if (wake === me) wake = null; try { r.abort(); } catch {} wakeHeard(t); return; }
        }
      };
      r.onerror = (ev) => {
        if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') { over = true; if (wake === me) wake = null; showToast('Allow the microphone so Joshua can hear his name.'); }
      };
      r.onend = () => { if (wake === me) wake = null; if (!over) scheduleStandby(); }; // Chrome stops after a while: start again
      try { r.start(); wakeLabel(); } catch { if (wake === me) wake = null; }
    }
    async function standbyWhisper() {
      let cancelled = false;
      const me = { stop() { cancelled = true; } };
      wake = me;
      let stream;
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } }); }
      catch { if (wake === me) wake = null; return; }
      if (cancelled || wake !== me) { stream.getTracks().forEach((t) => t.stop()); return; }
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = ctx.createMediaStreamSource(stream);
      const node = ctx.createScriptProcessor(4096, 1, 1);
      const ratio = ctx.sampleRate / 16000;
      const pre = []; let burst = null, quietSince = 0, busy = false, closed = false;
      const close = () => {
        if (closed) return; closed = true;
        try { node.disconnect(); src.disconnect(); } catch {}
        stream.getTracks().forEach((t) => t.stop());
        ctx.close().catch(() => {});
      };
      me.stop = () => { cancelled = true; close(); };
      const check = async (parts) => {
        const n = parts.reduce((a, p) => a + p.length, 0);
        const pcm = new Int16Array(n); let o = 0; for (const p of parts) { pcm.set(p, o); o += p.length; }
        const bytes = new Uint8Array(pcm.buffer); let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        try {
          const j = await apiJson('hear', { pcm: btoa(bin) }, 30000);
          if (cancelled || wake !== me || !j.text) return;
          if (ringing && ringWords(j.text)) return;
          if (WAKE_RE.test(j.text)) { wake = null; close(); wakeHeard(j.text); }
        } catch { /* a missed burst; keep listening */ }
      };
      node.onaudioprocess = (e) => {
        if (closed) return;
        const x = e.inputBuffer.getChannelData(0);
        let sum = 0; for (let i = 0; i < x.length; i++) sum += x[i] * x[i];
        const level = Math.sqrt(sum / x.length);
        const out = new Int16Array(Math.floor(x.length / ratio));
        for (let i = 0; i < out.length; i++) {
          const a = Math.floor(i * ratio), b = Math.max(a + 1, Math.min(x.length, Math.floor((i + 1) * ratio)));
          let t = 0; for (let k = a; k < b; k++) t += x[k];
          out[i] = Math.max(-1, Math.min(1, t / (b - a))) * 32767;
        }
        const now = performance.now();
        if (!burst) {
          pre.push(out); if (pre.length > 4) pre.shift(); // a little audio from just before you started
          if (level > 0.02) { burst = { parts: pre.splice(0), start: now }; quietSince = now; }
          return;
        }
        burst.parts.push(out);
        if (level > 0.012) quietSince = now;
        const dur = now - burst.start;
        if (now - quietSince > 700 || dur > 7000) {
          const b = burst; burst = null;
          if (dur < 300 || busy) return; // a click or a bump, or still checking the last one
          busy = true; check(b.parts).finally(() => { busy = false; });
        }
      };
      src.connect(node); node.connect(ctx.destination);
      wakeLabel();
    }

    window.startJoshua = async () => {
      setOrbState('idle');
      await refreshAll();
      setConnected(loaded);
      setInterval(async () => { await refreshAll(); setConnected(loaded); }, 5 * 60e3);
      setInterval(refreshMusic, 20000);
      api('warm', {}, 20000).catch(() => {});
      paintConvo();
      if (VOSK) window.JoshuaNative.voskStart();
      scheduleStandby();
      // No camera in the Portal app: it needs the Portal's memory for Joshua himself
      if (window.JoshuaNative) { const b = $('camBtn'); if (b) b.remove(); }
      else if (localStorage.getItem('jsd-camera') === 'on') startCamera(true);
    };
