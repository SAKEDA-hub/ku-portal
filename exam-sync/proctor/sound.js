'use strict';
// Синтезатор звуковых сигналов тревоги для преподавателя (Web Audio API)

(function (global) {
  let ctx = null;
  let enabled = true;
  try {
    if (localStorage.getItem('ku-proctor-sound') === 'off') enabled = false;
  } catch {}

  function ensureCtx() {
    if (!ctx) {
      const Ctx = global.AudioContext || global.webkitAudioContext;
      if (Ctx) ctx = new Ctx();
    }
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }

  function tone(freq, offset, dur, type, peak) {
    const c = ensureCtx();
    if (!c) return;
    const now = c.currentTime + offset;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type || 'sine';
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(peak || 0.22, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    osc.connect(gain);
    gain.connect(c.destination);
    osc.start(now);
    osc.stop(now + dur + 0.02);
  }

  function playCritical() {
    if (!enabled) return;
    tone(880, 0.00, 0.14, 'triangle', 0.28);
    tone(660, 0.16, 0.14, 'triangle', 0.25);
    tone(987, 0.34, 0.18, 'sawtooth', 0.20);
    tone(880, 0.54, 0.22, 'triangle', 0.26);
  }

  function playWarning() {
    if (!enabled) return;
    tone(740, 0.00, 0.14, 'sine', 0.22);
    tone(587, 0.16, 0.18, 'sine', 0.20);
  }

  document.addEventListener('pointerdown', () => ensureCtx(), { once: true });

  global.KUProctorSound = {
    isEnabled: () => enabled,
    setEnabled(on) {
      enabled = Boolean(on);
      try { localStorage.setItem('ku-proctor-sound', enabled ? 'on' : 'off'); } catch {}
      if (enabled) ensureCtx();
    },
    unlock: ensureCtx,
    playCritical,
    playWarning,
    playFor(severity) {
      if (severity === 'critical') playCritical();
      else playWarning();
    }
  };
})(window);
