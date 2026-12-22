// Turn-by-turn navigation following a computed route.
import { distToSegment, haversine, fmtDist, nativePlugin } from './util.js?v=20261222123214';
import { maneuverGlyph, isArrival } from './routing.js?v=20261222123214';

const OFF_ROUTE_M = 60;
const WRONG_WAY_M = 150;

export class Navigator {
  /**
   * @param route normalized trip from routing.js
   * @param hooks { onUpdate(state), onOffRoute(pos), onArrive(), onWaypoint(number) }
   */
  constructor(route, hooks) {
    this.route = route;
    this.hooks = hooks;
    this.along = null; // meters travelled along the route at the last good match
    this.lastPos = null; // position of that match
    this.maxAlong = 0;
    this.backCount = 0;
    this.offCount = 0;
    this.wp = 0; // next intermediate stop
    this.spoken = new Set();
    this.arrived = false;
  }

  /**
   * Match a position to the route: {d, i, at} = distance to it, segment, meters along it.
   * Looks first around the place we should have reached, because a route can pass the same spot
   * twice (loops, out and back) and the end must not be confused with the start.
   */
  match(pos, tol = OFF_ROUTE_M) {
    const { shape, cum } = this.route;
    const at = (i) => {
      const r = distToSegment(pos, shape[i], shape[i + 1]);
      return { d: r.d, i, at: cum[i] + (cum[i + 1] - cum[i]) * r.t };
    };
    if (this.along != null) {
      const moved = haversine(this.lastPos, pos);
      const expected = this.along + moved;
      let best = null, bestScore = Infinity;
      for (let i = 0; i < shape.length - 1; i++) {
        if (cum[i + 1] < this.along - 80) continue;
        if (cum[i] > this.along + moved * 2 + 150) break;
        const m = at(i);
        const score = m.d + Math.abs(m.at - expected) * 0.05;
        if (score < bestScore) { bestScore = score; best = m; }
      }
      if (best && best.d <= tol) return best;
    }
    // First fix, or lost: collect every separate pass of the route near this position.
    let nearest = { d: Infinity, i: 0, at: 0 }, run = null;
    const passes = [];
    for (let i = 0; i < shape.length - 1; i++) {
      const m = at(i);
      if (m.d < nearest.d) nearest = m;
      if (m.d > tol) { run = null; continue; }
      if (!run) passes.push(run = m);
      else if (m.d < run.d) passes[passes.length - 1] = run = m;
    }
    const good = passes.filter((p) => p.d <= nearest.d + 25);
    if (!good.length) return nearest;
    if (this.along == null) return good[0];
    return good.find((p) => p.at >= this.along) || good[good.length - 1];
  }

  /** @param accuracy GPS accuracy in meters: a vague position alone doesn't mean "off route". */
  update(pos, speedMs, accuracy = 0) {
    const { shape, cum, maneuvers, waypoints = [] } = this.route;
    if (this.arrived || shape.length < 2) return;
    const tol = Math.max(OFF_ROUTE_M, Math.min(accuracy || 0, 150));
    const total = cum[cum.length - 1];
    const m = this.match(pos, tol);
    const on = m.d <= tol;
    if (on) {
      this.offCount = 0;
      this.backCount = this.along != null && m.at < this.along - 1 ? this.backCount + 1 : m.at > this.along ? 0 : this.backCount;
      this.along = m.at;
      this.lastPos = pos;
      this.maxAlong = Math.max(this.maxAlong, m.at);
      // Driving back along the route: ask for a new one instead of silently counting up.
      if (this.backCount >= 3 && m.at < this.maxAlong - WRONG_WAY_M) { this.backCount = 0; this.hooks.onOffRoute(pos); }
    } else if (++this.offCount >= 3) {
      this.offCount = 0;
      this.hooks.onOffRoute(pos);
    }
    const along = this.along ?? 0;
    const remaining = Math.max(0, total - along);

    // Intermediate stops reached: on the route, or at the place itself (often a bit off the road).
    while (this.wp < waypoints.length) {
      const w = waypoints[this.wp];
      const reached = (on && along >= cum[w.index] - 30)
        || (this.along != null && along > cum[w.index] - 300 && haversine(pos, w.ll) < 60);
      if (!reached) break;
      this.wp++;
      this.say(`w${this.wp}`, `Ați ajuns la oprirea ${this.wp}.`);
      this.hooks.onWaypoint?.(this.wp);
    }

    // Next maneuver = first whose begin index is after our position.
    const seg = on ? m.i : this.segmentAt(along);
    let nextIdx = maneuvers.findIndex((mv) => mv.begin > seg);
    if (nextIdx < 0) nextIdx = maneuvers.length - 1;
    const next = maneuvers[nextIdx];
    const distToNext = Math.max(0, cum[Math.min(next.begin, cum.length - 1)] - along);
    const arrival = isArrival(next.type);
    const state = { remaining, remainingS: this.remainingTime(nextIdx, along, remaining, total), offRoute: !on };

    const end = shape[shape.length - 1];
    if ((on && remaining < 30) || (this.along != null && remaining < 300 && haversine(pos, end) < 40)) {
      this.arrived = true;
      this.say('arrive', 'Ați ajuns la destinație.');
      this.hooks.onUpdate({ ...state, remaining: 0, remainingS: 0, distToNext: null, glyph: '🏁', instruction: 'Ați ajuns la destinație.', offRoute: false, arrived: true });
      this.hooks.onArrive();
      return;
    }
    if (!on) {
      // The next turn is meaningless from here: don't show or say it.
      this.hooks.onUpdate({ ...state, distToNext: null, glyph: '⚠', instruction: 'Ești în afara traseului.' });
      return;
    }

    // Voice prompts. On foot they come much closer to the turn.
    const foot = this.route.mode === 'foot';
    const v = speedMs && speedMs > (foot ? 0.3 : 1) ? speedMs : foot ? 1.3 : 14;
    const near = foot ? 25 : Math.min(800, Math.max(90, v * 12));
    const early = distToNext < (foot ? 80 : Math.max(near * 2.5, 500)) && distToNext > near * 1.5;
    const inDist = `Peste ${fmtDist(distToNext).replace(',', ' virgulă ')}`;
    if (arrival) {
      // Valhalla's own text here is "you have arrived", which would be said hundreds of meters early.
      if (early) this.say(`a${nextIdx}`, `${inDist}, ajungeți la ${next.waypoint ? `oprirea ${next.waypoint}` : 'destinație'}.`);
    } else {
      if (early && next.verbal_transition_alert_instruction) this.say(`a${nextIdx}`, `${inDist}, ${next.verbal_transition_alert_instruction}`);
      if (distToNext <= near) this.say(`p${nextIdx}`, next.verbal_pre_transition_instruction || next.instruction);
    }

    this.hooks.onUpdate({
      ...state, distToNext,
      glyph: maneuverGlyph(next.type),
      instruction: !arrival ? next.instruction : `Continuați până la ${next.waypoint ? `oprirea ${next.waypoint}` : 'destinație'}`,
    });
  }

  segmentAt(along) {
    const i = this.route.cum.findIndex((c) => c > along);
    return i < 0 ? this.route.cum.length - 2 : Math.max(0, i - 1);
  }

  /** Remaining time from the per-maneuver times (a motorway and a mountain road differ a lot). */
  remainingTime(nextIdx, along, remaining, total) {
    const { maneuvers, cum, timeS } = this.route;
    const cur = maneuvers[nextIdx - 1];
    if (!cur || !maneuvers.every((mv) => Number.isFinite(mv.time))) return timeS * (remaining / (total || 1));
    const a = cum[cur.begin], b = cum[Math.min(cur.end, cum.length - 1)];
    const left = b > a ? Math.max(0, Math.min(1, (b - along) / (b - a))) : 0;
    return maneuvers.slice(nextIdx).reduce((sum, mv) => sum + mv.time, cur.time * left);
  }

  say(key, text) {
    if (this.spoken.has(key) || !text || this.muted) return;
    this.spoken.add(key);
    speak(text);
  }
}

/** Speak Romanian text. The Android WebView has no speechSynthesis, so there the native plugin is used. */
export function speak(text) {
  const tts = nativePlugin('TextToSpeech');
  if (tts) { Promise.resolve(tts.speak({ text, lang: 'ro-RO', rate: 1 })).catch(() => {}); return; }
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ro-RO';
    const ro = speechSynthesis.getVoices().find((vv) => vv.lang?.toLowerCase().startsWith('ro'));
    if (ro) u.voice = ro;
    speechSynthesis.speak(u);
  } catch {}
}
export function stopSpeaking() {
  const tts = nativePlugin('TextToSpeech');
  if (tts) { Promise.resolve(tts.stop?.()).catch(() => {}); return; }
  try { speechSynthesis.cancel(); } catch {}
}
export const canSpeak = () => !!nativePlugin('TextToSpeech') || 'speechSynthesis' in globalThis;

let audioCtx;
export function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch {}
}

export function beep() {
  if (!audioCtx) return;
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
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
