// Turn-by-turn navigation following a computed route.
import { distToSegment, fmtDist } from './util.js?v=20261211223758';
import { maneuverGlyph } from './routing.js?v=20261211223758';

const OFF_ROUTE_M = 60;

export class Navigator {
  /**
   * @param route normalized trip from routing.js
   * @param hooks { onUpdate(state), onOffRoute(pos), onArrive() }
   */
  constructor(route, hooks) {
    this.route = route;
    this.hooks = hooks;
    this.idx = 0; // last matched shape segment index
    this.offCount = 0;
    this.spoken = new Set();
    this.arrived = false;
  }

  /** Match position to the route, searching forward from the last match. */
  match(pos) {
    const { shape } = this.route;
    let best = { d: Infinity, i: this.idx, t: 0 };
    const from = Math.max(0, this.idx - 5);
    const to = Math.min(shape.length - 1, this.idx + 400);
    for (let i = from; i < to; i++) {
      const r = distToSegment(pos, shape[i], shape[i + 1]);
      if (r.d < best.d) best = { d: r.d, i, t: r.t };
    }
    if (best.d > 200) {
      // Lost: search the whole shape.
      for (let i = 0; i < shape.length - 1; i++) {
        const r = distToSegment(pos, shape[i], shape[i + 1]);
        if (r.d < best.d) best = { d: r.d, i, t: r.t };
      }
    }
    return best;
  }

  update(pos, speedMs) {
    if (this.arrived) return;
    const { shape, cum, maneuvers } = this.route;
    const m = this.match(pos);
    if (m.d > OFF_ROUTE_M) {
      if (++this.offCount >= 3) {
        this.offCount = 0;
        this.hooks.onOffRoute(pos);
      }
    } else {
      this.offCount = 0;
      this.idx = m.i;
    }
    const along = cum[m.i] + (cum[m.i + 1] - cum[m.i]) * m.t;
    const total = cum[cum.length - 1];
    const remaining = Math.max(0, total - along);

    // Next maneuver = first whose begin index is after our position.
    let nextIdx = maneuvers.findIndex((mv) => mv.begin > m.i);
    if (nextIdx < 0) nextIdx = maneuvers.length - 1;
    const next = maneuvers[nextIdx];
    const distToNext = Math.max(0, cum[Math.min(next.begin, cum.length - 1)] - along);

    // Remaining time: scale route time by remaining fraction.
    const remainingS = this.route.timeS * (remaining / (total || 1));

    // Voice prompts.
    const v = speedMs && speedMs > 1 ? speedMs : 14;
    const near = Math.min(800, Math.max(90, v * 12));
    if (next.verbal_transition_alert_instruction && distToNext < Math.max(near * 2.5, 500) && distToNext > near * 1.5) {
      this.say(`a${nextIdx}`, `Peste ${fmtDist(distToNext).replace(',', ' virgulă ')}, ${next.verbal_transition_alert_instruction}`);
    }
    if (distToNext <= near) this.say(`p${nextIdx}`, next.verbal_pre_transition_instruction || next.instruction);

    if (remaining < 30 || (nextIdx === maneuvers.length - 1 && distToNext < 25)) {
      this.arrived = true;
      this.say('arrive', 'Ați ajuns la destinație.');
      this.hooks.onArrive();
    }

    this.hooks.onUpdate({
      glyph: maneuverGlyph(next.type),
      instruction: [4, 5, 6].includes(next.type) && distToNext > 300 ? 'Continuați până la destinație' : next.instruction,
      street: (next.street_names || next.begin_street_names || []).join(', '),
      distToNext, remaining, remainingS,
      offRoute: m.d > OFF_ROUTE_M,
    });
  }

  say(key, text) {
    if (this.spoken.has(key) || !text || this.muted) return;
    this.spoken.add(key);
    speak(text);
  }
}

export function speak(text) {
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ro-RO';
    const ro = speechSynthesis.getVoices().find((vv) => vv.lang?.toLowerCase().startsWith('ro'));
    if (ro) u.voice = ro;
    speechSynthesis.speak(u);
  } catch {}
}

let audioCtx;
export function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch {}
}

export function beep() {
  if (!audioCtx) return;
  try {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.25, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.35);
    o.connect(g).connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + 0.35);
  } catch {}
}
