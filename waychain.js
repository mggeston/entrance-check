/* Waychain - guidance prototype.
   Two screens: a map of door estimates, and the Waychain device (BACK, MAIN, NEXT).
   Tracking fuses GPS, step detection, compass/gyro and the map (a particle filter: hundreds of guesses of
   where you are, moved with every step, kept out of buildings, nudged by GPS, pulled onto corners).
   Everything recorded stays on this phone (IndexedDB) until you export it. Nothing is sent anywhere. */
"use strict";
(() => {
const BUILD = "device-23";
// Several areas. The map always shows the doors of all of them. Guidance data (buildings, streets) is loaded for one area at a time:
// chosen by ?area=ely in the link, else the last area used, else St Albans; the first GPS fix loads the other area's
// guidance data if you are clearly there, and pressing Guide on a door loads that door's area. The map never reloads.
const AREAS = { stalbans: { name: "St Albans", guide: "guide_data.json", doors: "entrances.geojson", lat: 51.7525, lon: -0.3386 },
                ely: { name: "Ely", guide: "guide_data_ely.json", doors: "entrances_ely.geojson", lat: 52.3985, lon: 0.2635 },
                berkhamsted: { name: "Berkhamsted", guide: "guide_data_berkhamsted.json", doors: "entrances_berkhamsted.geojson", lat: 51.7605, lon: -0.5650 },
                yaizu: { name: "Yaizu", guide: "guide_data_yaizu.json", doors: "entrances_yaizu.geojson", lat: 34.8705, lon: 138.3190 } };
let AREA = (() => { const q = new URLSearchParams(location.search).get("area"), s = localStorage.getItem("waychain-area");
  if (q && AREAS[q]) { localStorage.setItem("waychain-area", q); return q; } return AREAS[s] ? s : "stalbans"; })();
const $ = id => document.getElementById(id);
const STORE = "waychain-sessions-v1", PREFS = "waychain-prefs-v1";
const prefs = Object.assign({ speech: "app", stride_scale: 1, stride_scale_n: 0 }, JSON.parse(localStorage.getItem(PREFS) || "{}"));
// stride is never learnt from GPS or measured by the user any more: forget anything learnt that way
delete prefs.auto_stride; delete prefs.auto_n; delete prefs.detector_ratio; prefs.stride_calibrated = false; prefs.stride = 0.70;
const savePrefs = () => localStorage.setItem(PREFS, JSON.stringify(prefs));
savePrefs();
let features = [], nextTick = 0, lastTickT = 0, speechEndT = 0, loop = null;
// quiet = for looking at only (VoiceOver is told the same thing another way)
function toast(msg, ms = 2500, quiet = false) { const t = $("toast"); if (!t) return; if (quiet) t.setAttribute("aria-hidden", "true"); else t.removeAttribute("aria-hidden"); t.textContent = msg; t.style.display = "block"; clearTimeout(t._h); t._h = setTimeout(() => t.style.display = "none", ms); }
const S = { started: false, gps: null, heading: null, headAcc: null, steps: 0, lastStepT: 0, motionOK: false, wake: null,
            perm: { orient: "not asked", motion: "not asked" } };

// ---------------------------------------------------------------- geometry
let GD = null, O = null, grid = new Map(), CELL = 25;
let GUIDE_AREA = null, guideLoading = null;
// download a data file; one more try after 2 seconds if it fails
function getJson(url) { const get = () => fetch(url, { cache: "no-cache" }).then(r => { if (!r.ok) throw new Error(url + " " + r.status); return r.json(); }); return get().catch(() => new Promise(ok => setTimeout(ok, 2000)).then(get)); }
function loadGuide(ak) {
  if (GUIDE_AREA === ak && GD) { guideLoading = null; return Promise.resolve(); }   // (drops a slower download of another town)
  if (guideLoading && guideLoading.ak === ak) return guideLoading.p;
  const p = getJson(AREAS[ak].guide).then(d => {
  if (!guideLoading || guideLoading.p !== p) return;   // another town was chosen while this one was downloading
  if (GD && GUIDE_AREA !== ak) { PF.P = null; logEv("area_switch", ak); }   // positions are in the new area's own metres
  GD = d; O = d.origin; grid = new Map(); segGrid = null; CORNERS = null; GUIDE_AREA = ak; AREA = ak; localStorage.setItem("waychain-area", ak);
  d.buildings.forEach((ring, i) => {
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    ring.forEach(([x, y]) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); });
    for (let gx = Math.floor(x0 / CELL); gx <= Math.floor(x1 / CELL); gx++) for (let gy = Math.floor(y0 / CELL); gy <= Math.floor(y1 / CELL); gy++) {
      const k = gx + "," + gy; if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i);
    }
  });
  if (!PF.ready() && S.gps && Date.now() - S.gps.t < 120000) PF.gps(S.gps);   // standing still, the phone may not send a new location for a while
  }).finally(() => { if (guideLoading && guideLoading.p === p) guideLoading = null; });
  guideLoading = { ak, p }; return p;
}
loadGuide(AREA).catch(() => toast("Could not load the map data. Check your connection."));
const ll2xy = (lat, lon) => [(lon - O.lon) * O.kx, (lat - O.lat) * O.ky];
const xy2ll = (x, y) => [O.lat + y / O.ky, O.lon + x / O.kx];
function inPoly(x, y, r) { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [xi, yi] = r[i], [xj, yj] = r[j]; if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) c = !c; } return c; }
function inBuilding(x, y) { const l = grid.get(Math.floor(x / CELL) + "," + Math.floor(y / CELL)); if (!l) return false; for (const i of l) if (inPoly(x, y, GD.buildings[i])) return true; return false; }
const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
const norm180 = a => ((a + 540) % 360) - 180;
const bearing = (x0, y0, x1, y1) => (deg(Math.atan2(x1 - x0, y1 - y0)) + 360) % 360;
function gauss() { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }

let AC = null, acClock = 0, acMoved = 0;
function newAudio() {
  const old = AC, a = AC = new (window.AudioContext || window.webkitAudioContext)(); acClock = 0; acMoved = Date.now();
  a.onstatechange = () => { acMoved = Date.now(); rec("snd", [Date.now(), "audio_state", 0, a.state]); };
  try { if (old && old.state !== "closed") old.close(); } catch (e) {}
}
// true if the sound engine says it is running but its clock has not moved for 2.5 seconds
function audioFrozen() {
  if (!AC || AC.state !== "running") return false;
  if (AC.currentTime !== acClock) { acClock = AC.currentTime; acMoved = Date.now(); return false; }
  return Date.now() - acMoved > 2500;
}
// A short silent sound file, played on a loop. On iPhone, a playing <audio> element switches the page into
// "playback" mode (like a music app), so beeps and speech are heard even with the silent switch on.
let silentEl = null;
function silentWavUrl() {
  const n = 4000, b = new ArrayBuffer(44 + n), v = new DataView(b), w = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + n, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, "data"); v.setUint32(40, n, true);
  for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([b], { type: "audio/wav" }));
}
function unlockAudio() {
  try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch (e) {}   // iOS 17+: ignore the silent switch
  try { if (!silentEl) { silentEl = document.createElement("audio"); silentEl.src = silentWavUrl(); silentEl.loop = true; silentEl.setAttribute("playsinline", ""); silentEl.setAttribute("x-webkit-airplay", "deny"); }
        const pr = silentEl.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
  try { if (!AC || AC.state === "closed" || audioFrozen()) newAudio(); AC.resume(); } catch (e) {}
  try { if ("speechSynthesis" in window && !S.speechUnlocked) { S.speechUnlocked = true; const u = new SpeechSynthesisUtterance(" "); u.volume = 0; speechSynthesis.speak(u); } } catch (e) {}  // unlock speech inside the tap
}
let headX = null, headY = null;
// Compass correction: phone compasses are often pulled 10-20 degrees off by steel shopfronts and the phone itself.
// When you walk steadily along a pavement, your true direction is almost exactly along the street, so the
// average difference between compass and street direction is the compass error. Learnt slowly; capped at 25 degrees.
const CMP = { off: 0, n: 0 };
function setHeading(h, acc) {
  const t = Date.now();
  // smooth on the circle (iOS already fuses the gyroscope into this compass heading)
  const a = 0.25, x = Math.sin(rad(h)), y = Math.cos(rad(h));
  headX = headX == null ? x : headX + a * (x - headX); headY = headY == null ? y : headY + a * (y - headY);
  S.headRaw = (deg(Math.atan2(headX, headY)) + 360) % 360; S.headAcc = acc;
  S.heading = S.headRaw;
  if (t - (S.lastHeadRec || 0) > 200) { S.lastHeadRec = t; rec("hd", [t, Math.round(S.heading), acc == null ? null : Math.round(acc), Math.round(S.headRaw), S.tilt ? S.tilt[0] : null, S.tilt ? S.tilt[1] : null, S.alpha == null ? null : Math.round(S.alpha)]); }
}
function onOrient(e) { if (e.beta != null) S.tilt = [Math.round(e.beta), Math.round(e.gamma)]; if (e.alpha != null) S.alpha = e.alpha;
  if (e.webkitCompassHeading != null && e.webkitCompassHeading >= 0) { S.lastOrientT = Date.now(); S.headSrc = "compass"; setHeading(e.webkitCompassHeading, e.webkitCompassAccuracy); } }
const compassLive = () => S.lastOrientT && Date.now() - S.lastOrientT < 3000;
const motionLive = () => S.lastMotionT && Date.now() - S.lastMotionT < 3000;
function onOrientAbs(e) { if (e.alpha != null && e.webkitCompassHeading == null) setHeading((360 - e.alpha) % 360, null); }

// step detector on the size of the acceleration (works in a hand or pocket)
// Version 2 (tested in replay, see scripts/91_step_report.py). A strong bump is a step, exactly as before. Two additions, both
// based on your walking rhythm (the usual time between your last few steps):
// 1. The page sometimes freezes for about a second and no motion readings arrive. If you were walking in a steady
//    rhythm before it and are still stepping after it, the steps that fell inside the freeze are added.
// 2. A gentle bump counts if it comes when the next step is due.
// (Tried and dropped: counting four evenly spaced gentle bumps. It helped no walk and counted a phone being handled.)
const SD = { g: 9.81, s: 0, up: true, peak: 0, valley: 0, avgPeak: 1.5, last: 0, accBuf: [], gaps: [], prevT: 0, lost: 0 };
function rhythm() {   // usual time between steps (ms), or null if you're not walking steadily
  const v = SD.gaps.slice(-4); if (v.length < 3) return null;
  const a = [...v].sort((x, y) => x - y); return a[a.length - 1] / a[0] < 1.6 ? a[a.length >> 1] : null;
}
function countStep(t, pk) {
  const since = t - SD.last, P = rhythm(); let n = 1;
  if (SD.lost && P && since < 3000) n = Math.max(1, Math.min(Math.round(since / P), 1 + Math.ceil(SD.lost / P)));   // steps lost in a freeze
  if (n > 1) logEv("steps_in_freeze", { added: n - 1, freeze_ms: SD.lost });
  if (since > 1500 * n) SD.gaps.length = 0; else { SD.gaps.push(since / n); if (SD.gaps.length > 6) SD.gaps.shift(); }
  const from = SD.last; SD.last = t; SD.lost = 0;
  SD.avgPeak += 0.2 * (pk - SD.avgPeak);
  for (let k = 1; k <= n; k++) onStep(k === n ? t : Math.round(from + since * k / n));
}
function bump(t, pk) {
  const since = t - SD.last; if (since <= 280) return;
  if (pk > Math.max(0.6, 0.45 * SD.avgPeak)) { countStep(t, pk); return; }        // strong: as before
  const P = rhythm();
  if (P && pk >= 0.3 && since > 0.65 * P && since < 1.5 * P && pk > 0.2 * SD.avgPeak) countStep(t, pk);   // gentle, but the next step was due
}
function onMotion(e) {
  const a = e.accelerationIncludingGravity; if (!a || a.x == null) return;
  S.lastMotionT = Date.now();
  S.motionOK = true;
  const t = Date.now(), m = Math.hypot(a.x, a.y, a.z);
  if (SD.prevT && t - SD.prevT > 250) { SD.lost += t - SD.prevT; if (t - SD.prevT > 400) rec("frz", [t, t - SD.prevT]); }
  SD.prevT = t;
  SD.g += 0.02 * (m - SD.g); SD.s += 0.25 * ((m - SD.g) - SD.s);
  if (t - (SD.lastAccRec || 0) >= 40) { SD.lastAccRec = t; rec("acc", [t, Math.round(SD.s * 100) / 100, Math.round(a.x * 100) / 100, Math.round(a.y * 100) / 100, Math.round(a.z * 100) / 100]); }
  const r = e.rotationRate; if (r && r.alpha != null && t - (SD.lastRotRec || 0) >= 40) { SD.lastRotRec = t; rec("rot", [t, Math.round(r.alpha), Math.round(r.beta), Math.round(r.gamma)]); }
  const hyst = 0.25;
  if (SD.up) {
    if (SD.s > SD.peak) SD.peak = SD.s;
    if (SD.s < SD.peak - hyst) { bump(t, SD.peak); SD.up = false; SD.valley = SD.s; }
  } else {
    if (SD.s < SD.valley) SD.valley = SD.s;
    if (SD.s > SD.valley + hyst) { SD.up = true; SD.peak = SD.s; }
  }
}
// ---------------------------------------------------------------- no-compass mode
// GPS gives three things: position (often 5-15 m out near buildings), speed and direction of travel.
// Speed and direction come from the Doppler shift of the satellite signals, which stays accurate (about
// 0.2 m/s and 10-20 degrees when walking) even when the position is pulled off. So when the phone gives no
// compass or step readings, we move the position guesses by GPS speed x time, in the GPS direction of travel,
// snapped to the street you're walking along. Your start door or a corner gives the absolute position.
function setVirtualHeading(h, src) {
  S.headSrc = src; headX = null; headY = null;           // jump straight to it, no smoothing lag
  setHeading(h, null);
}
function gpsMotion(g) {
  const prev = S.prevGps; S.prevGps = g;
  if (compassLive() && motionLive()) return;              // normal sensors are working: nothing to do
  if (!prev || !PF.ready()) return;
  const dt = (g.t - prev.t) / 1000; if (dt <= 0 || dt > 5) return;
  const spd = g.spd != null && g.spd >= 0 ? g.spd : null;
  if (spd == null || spd < 0.35) return;                  // standing still (or no speed reading)
  let h = g.hdg != null && g.hdg >= 0 && !isNaN(g.hdg) ? g.hdg : null;
  if (!compassLive()) {
    if (h == null && S.heading != null) h = S.heading;   // keep the last known direction
    if (h == null) return;
    const e = PF.est(), s = streetNear(e.x, e.y, 25);
    if (s) { let d = norm180(h - s.brg); const along = Math.abs(d) < 90 ? s.brg : (s.brg + 180) % 360; if (Math.abs(norm180(h - along)) < 35) h = along; }
    setVirtualHeading(h, "GPS direction of travel");
  } else h = S.heading;
  if (!motionLive()) {
    const len = spd * dt; rec("gmove", [g.t, +len.toFixed(2), Math.round(h)]);
    PF.step(h, len); stepHeads.push(h); if (stepHeads.length > 12) stepHeads.shift();
  }
}
// ---------------------------------------------------------------- particle filter
const N = 300;
// ---------------------------------------------------------------- automatic corner fix
// Building corners are fixed, known points. When the compass and steps show you walked straight, turned
// about a right angle and walked straight again, and the map has a building corner near where the app thinks
// you are that turns the same way, you must have just gone round that corner: pull the position onto it.
let CORNERS = null;
function buildCorners() {
  CORNERS = [];
  const open = (x, y) => !inBuilding(x, y);
  for (const ring of GD.buildings) {
    const n = ring.length - (ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? 1 : 0);
    for (let i = 0; i < n; i++) {
      const V = ring[i], A = ring[(i - 1 + n) % n], B = ring[(i + 1) % n];
      const l1 = Math.hypot(A[0] - V[0], A[1] - V[1]), l2 = Math.hypot(B[0] - V[0], B[1] - V[1]);
      if (l1 < 3 || l2 < 3) continue;                                  // ignore little notches
      const u1 = [(A[0] - V[0]) / l1, (A[1] - V[1]) / l1], u2 = [(B[0] - V[0]) / l2, (B[1] - V[1]) / l2];
      const ang = deg(Math.acos(Math.max(-1, Math.min(1, u1[0] * u2[0] + u1[1] * u2[1]))));
      if (ang < 60 || ang > 120) continue;                             // roughly square corners only
      let bx = -(u1[0] + u2[0]), by = -(u1[1] + u2[1]); const bl = Math.hypot(bx, by) || 1; bx /= bl; by /= bl;
      const P = [V[0] + bx * 1.5, V[1] + by * 1.5];                    // where you stand going round it
      if (!open(P[0], P[1]) || !open(V[0] + bx * 0.5, V[1] + by * 0.5)) continue;   // inside corner / joined to next building
      // both walls of the corner must face open ground (a street corner, not a wall shared with the next shop)
      const q1 = [V[0] + u1[0] * 2.5 + bx * 1.2, V[1] + u1[1] * 2.5 + by * 1.2], q2 = [V[0] + u2[0] * 2.5 + bx * 1.2, V[1] + u2[1] * 2.5 + by * 1.2];
      const f1 = [V[0] + u1[0] * 2.5 - u2[0] * 1.2, V[1] + u1[1] * 2.5 - u2[1] * 1.2], f2 = [V[0] + u2[0] * 2.5 - u1[0] * 1.2, V[1] + u2[1] * 2.5 - u1[1] * 1.2];
      if (!open(f1[0], f1[1]) || !open(f2[0], f2[1]) || !open(q1[0], q1[1]) || !open(q2[0], q2[1])) continue;
      // walking round it you go either "towards V along wall 1, then away along wall 2" or the reverse
      CORNERS.push({ x: P[0], y: P[1], vx: V[0], vy: V[1], inA: bearing(0, 0, -u1[0], -u1[1]), outA: bearing(0, 0, u2[0], u2[1]), inB: bearing(0, 0, -u2[0], -u2[1]), outB: bearing(0, 0, u1[0], u1[1]) });
    }
  }
}
const stepLog = [], CORNER_LOG = [];   // per step: heading used, and where the app thought you were
function circMean(a) { let s = 0, c2 = 0; for (const v of a) { s += Math.sin(rad(v)); c2 += Math.cos(rad(v)); } return (deg(Math.atan2(s, c2)) + 360) % 360; }
function cornerCheck() {
  if (!PF.ready()) return;
  const e = PF.est(); stepLog.push({ h: S.heading, x: e.x, y: e.y, n: S.steps }); if (stepLog.length > 16) stepLog.shift();
  if (stepLog.length < 9 || S.steps - (PF.lastTurnStep || -99) < 8) return;
  const L = stepLog.length, before = stepLog.slice(L - 9, L - 5).map(s => s.h), after = stepLog.slice(L - 3).map(s => s.h);
  const spread = a => { const m = circMean(a); return Math.max(...a.map(v => Math.abs(norm180(v - m)))); };
  if (spread(before) > 25 || spread(after) > 25) return;                     // must be straight walking before and after
  const hb = circMean(before), ha = circMean(after), turn = norm180(ha - hb);
  if (Math.abs(turn) < 50 || Math.abs(turn) > 130) return;                   // a corner, not a wobble or a U-turn
  PF.lastTurnStep = S.steps;
  if (!CORNERS) buildCorners();
  const fitLine = pts => { const mx = pts.reduce((s, p) => s + p.x, 0) / pts.length, my = pts.reduce((s, p) => s + p.y, 0) / pts.length; return { mx, my }; };
  const b0 = fitLine(stepLog.slice(L - 9, L - 5)), a0 = fitLine(stepLog.slice(L - 3));
  // lines: through b0 with direction hb, through a0 with direction ha; solve b0 + s*db = a0 + t*da
  const db = [Math.sin(rad(hb)), Math.cos(rad(hb))], da = [Math.sin(rad(ha)), Math.cos(rad(ha))], den = db[0] * da[1] - db[1] * da[0];
  let at;
  if (Math.abs(den) < 0.3) at = stepLog[L - 4];
  else { const rx = a0.mx - b0.mx, ry = a0.my - b0.my, s = (rx * da[1] - ry * da[0]) / den; at = { x: b0.mx + s * db[0], y: b0.my + s * db[1] }; }
  const R = Math.max(6, Math.min(12, 2.5 * e.sd));
  const near = [];
  for (const k of CORNERS) {
    const d = Math.hypot(k.x - at.x, k.y - at.y); if (d > R) continue;
    const okA = Math.abs(norm180(hb - k.inA)) < 35 && Math.abs(norm180(ha - k.outA)) < 35, okB = Math.abs(norm180(hb - k.inB)) < 35 && Math.abs(norm180(ha - k.outB)) < 35;
    if (okA || okB) near.push({ k, d });
  }
  near.sort((a, b) => a.d - b.d);
  const info = { turn: Math.round(turn), est: [+at.x.toFixed(2), +at.y.toFixed(2)], sd: +e.sd.toFixed(2), candidates: near.length };
  if (!near.length) { logEv("turn_no_corner", info); CORNER_LOG.push(Object.assign({ result: "no corner" }, info)); return; }
  const best = near[0];
  if (near.length > 1 && Math.hypot(near[1].k.x - best.k.x, near[1].k.y - best.k.y) > 3 && near[1].d < best.d + 3) { logEv("turn_ambiguous_corner", info); CORNER_LOG.push(Object.assign({ result: "ambiguous" }, info)); return; }
  // where you should be now = the corner + how far you've walked since turning
  const tx = best.k.x + (e.x - at.x), ty = best.k.y + (e.y - at.y), sd = 1.8;
  let tot = 0; const g = PF.P.map(p => { const v = p.w * Math.exp(-0.5 * ((p.x - tx) ** 2 + (p.y - ty) ** 2) / (sd * sd)); tot += v; return v; });
  if (tot > 1e-6) PF.P.forEach((p, i) => p.w = g[i] + 1e-12);
  else { const dx = tx - e.x, dy = ty - e.y; PF.P.forEach(p => { p.x += dx + gauss() * 0.8; p.y += dy + gauss() * 0.8; }); }   // estimate was too far off: move it
  PF.norm(); PF.resample && PF.resample();
  const e2 = PF.est(); PF.lastReset = { t: Date.now(), why: "corner" }; PF.stepsSinceReset = 0; PF.U = [0, 0]; PF.Dused = [0, 0];
  CORNER_LOG.push(Object.assign({ result: "fixed", corner_pt: [+best.k.x.toFixed(1), +best.k.y.toFixed(1)] }, info));
  logEv("corner_fix", Object.assign(info, { corner: [+best.k.vx.toFixed(2), +best.k.vy.toFixed(2)], moved_m: +Math.hypot(e2.x - e.x, e2.y - e.y).toFixed(2), how: tot > 1e-6 ? "reweight" : "shift" }));
  stepLog.length = 0;
}

const PF = {
  P: null, stepsSinceReset: 0, lastReset: null, lastGpsUse: 0,
  init(x, y, sd, why, biasSd = 0) {
    // biasSd > 0 when we start from a known place (a door): then the GPS offset can be learnt from the walk
    stepLog.length = 0; this.lastTurnStep = -99;
    this.P = [];
    for (let i = 0; i < N; i++) {
      let px, py, k = 0;
      do { px = x + gauss() * sd; py = y + gauss() * sd; k++; } while (inBuilding(px, py) && k < 20);
      this.P.push({ x: px, y: py, hb: gauss() * 8, s: 1 + gauss() * 0.12, bx: gauss() * biasSd, by: gauss() * biasSd, w: 1 / N });
    }
    this.stepsSinceReset = 0; this.U = [0, 0]; this.Dused = [0, 0]; this.lastReset = { t: Date.now(), why }; logEv("reset", why);
  },
  ready() { return !!this.P; },
  gps(g) {
    if (g.acc > 40) return;
    const [x, y] = ll2xy(g.lat, g.lon);
    if (!this.P) { this.init(x, y, Math.max(g.acc, 10), "first_gps"); return; }
    if (g.t - this.lastGpsUse < 2500) return;  // GPS errors are correlated; don't let repeated fixes overwhelm the steps
    this.lastGpsUse = g.t;
    // each guess carries its own idea of the GPS offset (GPS on a high street is often 10 m out in the same direction for minutes)
    const sd = Math.max(g.acc, 5);
    this.P.forEach(p => { p.bx += gauss() * 0.4; p.by += gauss() * 0.4;
      const d2 = (p.x + p.bx - x) ** 2 + (p.y + p.by - y) ** 2; p.w *= Math.exp(-0.5 * d2 / (sd * sd)) ** 0.5 + 1e-6; });
    this.norm();
  },
  step(h, len) {
    if (!this.P) return;
    this.stepsSinceReset += len == null ? 1 : len / strideNow();
    if (len == null) { const s0 = strideNow(), ux = Math.sin(rad(h)), uy = Math.cos(rad(h));
      this.U[0] += ux; this.U[1] += uy; this.Dused[0] += s0 * ux; this.Dused[1] += s0 * uy; }
    for (const p of this.P) {
      const hh = rad(h + p.hb + gauss() * 4), L = len == null ? strideNow() * p.s * (1 + gauss() * 0.06) : len * (1 + gauss() * 0.08);
      p.x += L * Math.sin(hh); p.y += L * Math.cos(hh);
      if (inBuilding(p.x, p.y)) p.w *= 0.02;
    }
    // pavement rule: while guiding to a door and walking on its side of the street, stay within ~6 m of the shopfront
    if (G.active && G.door) {
      const d = G.door, o = d.info.out, f = d.info.fdir, m = this.est();
      const mOut = (m.x - d.x) * o[0] + (m.y - d.y) * o[1], mAl = (m.x - d.x) * f[0] + (m.y - d.y) * f[1];
      if (mOut < 12 && Math.abs(mAl) < 80) for (const p of this.P) {
        const out = (p.x - d.x) * o[0] + (p.y - d.y) * o[1]; if (out > 6) p.w *= Math.exp(-0.5 * ((out - 6) / 2) ** 2) + 1e-4; }
    }
    this.norm(); const e = this.est();
    rec("est", [Date.now(), +e.x.toFixed(2), +e.y.toFixed(2), +e.sd.toFixed(2)]);
  },
  snapJunction(maxD, sd, why, aheadOnly) {
    if (!this.P || !GD) return false;
    const e = this.est();
    let best = null, bd = 1e9;
    for (const j of GD.junctions) {
      const d = Math.hypot(j.x - e.x, j.y - e.y);
      if (aheadOnly && S.heading != null && Math.abs(norm180(bearing(e.x, e.y, j.x, j.y) - S.heading)) > 100 && d > 6) continue;
      if (d < bd) { bd = d; best = j; }
    }
    if (!best || bd > maxD) { logEv("junction_not_found", why); return false; }
    this.P.forEach(p => { const d2 = (p.x - best.x) ** 2 + (p.y - best.y) ** 2; p.w *= Math.exp(-0.5 * d2 / (sd * sd)) + 1e-9;
      if (Math.abs(p.bx) + Math.abs(p.by) < 0.01) { p.bx = gauss() * 8; p.by = gauss() * 8; } });
    this.norm(); this.stepsSinceReset = 0; this.U = [0, 0]; this.Dused = [0, 0]; this.lastReset = { t: Date.now(), why: why + ": " + best.names.join(" / ") };
    logEv("junction_reset", this.lastReset.why + ` (moved ${bd.toFixed(1)} m)`);
    return true;
  },
  norm() {
    let s = 0; for (const p of this.P) s += p.w;
    if (!(s > 1e-12)) { const g = S.gps; if (g) { const [x, y] = ll2xy(g.lat, g.lon); this.init(x, y, Math.max(g.acc, 10), "lost_reinit_from_gps"); } return; }
    let n2 = 0; for (const p of this.P) { p.w /= s; n2 += p.w * p.w; }
    if (1 / n2 < N / 2) this.resample();
  },
  resample() {
    const out = [], step = 1 / N; let u = Math.random() * step, c = this.P[0].w, i = 0;
    for (let m = 0; m < N; m++) { while (u > c && i < N - 1) { i++; c += this.P[i].w; } const p = this.P[i];
      out.push({ x: p.x + gauss() * 0.3, y: p.y + gauss() * 0.3, hb: p.hb + gauss() * 1, s: p.s + gauss() * 0.01, bx: p.bx + gauss() * 0.2, by: p.by + gauss() * 0.2, w: 1 / N }); u += step; }
    this.P = out;
  },
  // the stride estimate improved: re-measure every step since the last door/corner with the new stride
  retro() {
    if (!this.P || !this.U) return;
    const s = strideNow(), dx = s * this.U[0] - this.Dused[0], dy = s * this.U[1] - this.Dused[1];
    if (Math.hypot(dx, dy) < 0.05) return;
    for (const p of this.P) { p.x += p.s * dx; p.y += p.s * dy; if (inBuilding(p.x, p.y)) p.w *= 0.05; }
    this.Dused = [s * this.U[0], s * this.U[1]]; this.norm();
  },
  est() {
    let x = 0, y = 0; for (const p of this.P) { x += p.w * p.x; y += p.w * p.y; }
    let v = 0, bx = 0, by = 0; for (const p of this.P) { v += p.w * ((p.x - x) ** 2 + (p.y - y) ** 2); bx += p.w * (p.bx || 0); by += p.w * (p.by || 0); }
    return { x, y, sd: Math.sqrt(v), gps_bias: [bx, by] };
  }
};

// ---------------------------------------------------------------- audio
// Restart the tone engine only when nothing is being spoken (never touch the silent audio track here:
// starting it while speech plays cuts the speech off on iPhone).
function wakeAudio() { if (SPEAKING) return; try { if (AC && AC.state !== "running") AC.resume(); } catch (e) {} }
document.addEventListener("visibilitychange", () => { if (!document.hidden) setTimeout(wakeAudio, 300); });
function beep(f, dur, vol = 0.25, when = 0, type = "sine", what = "beep") {
  if (!AC) { rec("snd", [Date.now(), what, Math.round(f), "no_audio"]); return; }
  rec("snd", [Math.round(Date.now() + when * 1000), what, Math.round(f), AC.state]);
  if (AC.state !== "running") { wakeAudio(); S.audioHiccups = (S.audioHiccups || 0) + 1; }
  const t0 = AC.currentTime + when, o = AC.createOscillator(), g = AC.createGain();
  o.frequency.value = f; o.type = type; g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(vol, t0 + 0.005); g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
  if (!String(what).startsWith("tick")) S.sndBusyUntil = Math.max(S.sndBusyUntil || 0, Date.now() + (when + dur) * 1000 + 40);   // speech waits for button sounds
  o.connect(g).connect(AC.destination); o.start(t0); o.stop(t0 + dur + 0.02);
}
function chime() { beep(660, 0.25, 0.3, 0, "sine", "chime"); beep(880, 0.25, 0.3, 0.18, "sine", "chime"); beep(1320, 0.5, 0.3, 0.36, "sine", "chime"); }
let voice = null;
function pickVoice() { const v = speechSynthesis.getVoices(); voice = v.find(x => x.lang === "en-GB") || v.find(x => x.lang && x.lang.startsWith("en")) || null; }
if ("speechSynthesis" in window) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }
function fixUnits(t) { return t.replace(/\b1 metres\b/g, "1 metre"); }
let SPEAKING = false, speakUntil = 0; const UTTS = [];   // keep utterances referenced (iOS drops onend otherwise)
function speechDone() { if (UTTS.length) return; if (SPEAKING) rec("speech", [Date.now(), "all_done"]); SPEAKING = false; speechEndT = Date.now(); setTimeout(() => { wakeAudio(); nextTick = 0; }, 250); }
setInterval(() => { if (SPEAKING && Date.now() > speakUntil + (speechSynthesis.speaking ? 3000 : 0)) { rec("speech", [Date.now(), "end_never_reported"]); UTTS.length = 0; speechDone(); } }, 500);   // safety net if iOS never reports the end
let SAY_GEN = 0, SAY_AT = 0;   // sentences keep their order; an interrupting sentence drops ones still waiting
function say(text, interrupt = true, onDone) {
  text = fixUnits(text);
  if (prefs.speech === "voiceover") {     // VoiceOver reads it, so the two voices don't talk over each other
    const L = $("gLive"); L.textContent = ""; setTimeout(() => { L.textContent = text; }, 60);
    rec("said", [Date.now(), text, "voiceover"]); return;
  }
  if (!("speechSynthesis" in window)) return;
  const busy = speechSynthesis.speaking || speechSynthesis.pending;
  if (interrupt) { SAY_GEN++; SAY_AT = 0; speakUntil = 0; if (busy) speechSynthesis.cancel(); }
  const gen = SAY_GEN;
  // No named voice: iPhone's default English voice is always installed (a chosen voice may not be downloaded and stay silent).
  const u = new SpeechSynthesisUtterance(text); u.lang = "en-GB"; u.rate = 1.05;
  let started = false, tries = 0;
  u.onstart = () => { started = true; rec("speech", [Date.now(), "start", text]); };
  u.onend = u.onerror = ev => { rec("speech", [Date.now(), ev && ev.type === "error" ? "error " + (ev.error || "") : "end", text]);
    const k = UTTS.indexOf(u); if (k >= 0) UTTS.splice(k, 1); speechDone(); if (onDone) { const f = onDone; onDone = null; f(); } };
  if (onDone) setTimeout(() => { if (onDone) { const f = onDone; onDone = null; f(); } }, 1500 + text.length * 75);   // if iOS never reports the end
  SPEAKING = true; speakUntil = Math.max(speakUntil, Date.now()) + 1500 + text.length * 75; UTTS.push(u);
  rec("said", [Date.now(), text, interrupt ? "interrupting" : "queued"]);
  // wait for any button sound to finish, and leave a gap after a cancel, before speaking
  const go = () => { if (gen !== SAY_GEN) { const k = UTTS.indexOf(u); if (k >= 0) UTTS.splice(k, 1); rec("speech", [Date.now(), "dropped_for_newer", text]); speechDone(); return; }
    tries++; const t0 = Date.now(); try { speechSynthesis.speak(u); } catch (e) { rec("speech", [Date.now(), "error throw", text]); }
    // self-check: if speech hasn't really started, try once more, then give up so the ticks don't wait in silence
    const check = () => { if (started || !UTTS.includes(u)) return;
      if (speechSynthesis.speaking && Date.now() - t0 < 30000) { setTimeout(check, 1000); return; }   // still waiting behind another sentence: not a failure
      if (tries < 2) { rec("speech", [Date.now(), "no_start_retry", text]); speechSynthesis.cancel(); setTimeout(go, 120); }
      else { rec("speech", [Date.now(), "no_start_gave_up", text]); const k = UTTS.indexOf(u); if (k >= 0) UTTS.splice(k, 1); SPEAKING = false; speakUntil = 0; speechEndT = Date.now(); } }; setTimeout(check, 2500); };
  const wait = Math.max(interrupt && busy ? 80 : 0, (S.sndBusyUntil || 0) - Date.now());
  const at = Math.max(Date.now() + wait, SAY_AT); SAY_AT = at + 1;
  if (at > Date.now()) setTimeout(go, at - Date.now()); else go();
}

// ---------------------------------------------------------------- sessions (private, on this phone)
let SES = null, G = { active: false };
// Sessions are kept in IndexedDB (room for hundreds of MB of sensor data), with a copy in memory so that
// Export can run instantly inside your tap (iPhone's Share sheet needs that).
let ALL = [], DB = null;
const idbReady = new Promise(res => {
  try {
    const rq = indexedDB.open("waychain", 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore("sessions", { keyPath: "id" });
    rq.onsuccess = () => { DB = rq.result; const g = DB.transaction("sessions").objectStore("sessions").getAll();
      g.onsuccess = () => { const have = new Set(ALL.map(s => s.id)); g.result.forEach(s => { if (!have.has(s.id)) ALL.push(s); });
        try { const old = JSON.parse(localStorage.getItem(STORE) || "null");      // move older sessions across
              if (old && old.sessions) { old.sessions.forEach(s => { if (!ALL.some(x => x.id === s.id)) { ALL.push(s); idbPut(s); } }); localStorage.removeItem(STORE); } } catch (e) {}
        res(true); };
      g.onerror = () => res(false); };
    rq.onerror = () => res(false);
  } catch (e) { res(false); }
});
function idbPut(s) { if (!DB) return; const st = () => DB.transaction("sessions", "readwrite").objectStore("sessions");
  try { st().put(s); } catch (e) { try { st().put(JSON.parse(JSON.stringify(s))); } catch (e2) { toast2("Could not save: please export sessions"); } } }
function loadAll() { return { sessions: ALL }; }
function newSession() {
  SES = { id: "s" + Date.now(), started: new Date().toISOString(), app: "waychain-device", version: 2, build: BUILD, area: AREA, ua: navigator.userAgent,
          stride_m: prefs.stride, stride_calibrated: prefs.stride_calibrated, attempts: [], at_door: [], calibrations: [], free: { gps: [], step: [], hd: [], est: [], acc: [], rot: [], ev: [] } };
  persist();
}
function persist() {
  if (!SES) return;
  if (G.active && G.att) SES.live_attempt = Object.assign({}, G.att.meta, { log: G.att.log, at_door: G.att.at_door, in_progress: true, saved_at: new Date().toISOString() });
  else delete SES.live_attempt;
  const i = ALL.findIndex(s => s.id === SES.id);
  if (i >= 0) ALL[i] = SES; else ALL.push(SES);
  if (DB) idbPut(SES); else idbReady.then(() => idbPut(SES));
}
setInterval(persist, 10000);
window.addEventListener("pagehide", persist);
document.addEventListener("visibilitychange", () => { if (document.hidden) persist(); });   // iPhone: switching app / locking
function cur() { return G.active && G.att ? G.att.log : (SES ? SES.free : null); }
function rec(kind, v) { const L = cur(); if (!L) return; (L[kind] = L[kind] || []).push(v);
  // keep the between-attempt log from growing without limit
  if (!G.active && L[kind].length > 150000) L[kind].splice(0, L[kind].length - 150000); }
function logEv(type, detail) { rec("ev", [Date.now(), type, detail]); }
function toast2(m) { if (typeof toast === "function") toast(m); }

function snapshot(door, why) {
  const e = PF.ready() ? PF.est() : null, g = S.gps;
  const s = { t: new Date().toISOString(), why, door_id: door.id, door_osm_id: door.osm_id, door_name: door.name,
    door_map_lat: door.lat, door_map_lon: door.lon,
    gps: g ? { lat: +g.lat.toFixed(7), lon: +g.lon.toFixed(7), acc_m: Math.round(g.acc * 10) / 10, age_s: Math.round((Date.now() - g.t) / 100) / 10 } : null,
    heading_deg: S.heading == null ? null : Math.round(S.heading), compass_acc_deg: S.headAcc,
    steps_since_reset: PF.stepsSinceReset, metres_since_reset: +(PF.stepsSinceReset * strideNow()).toFixed(1), last_reset: PF.lastReset,
    fused: e ? (() => { const [la, lo] = xy2ll(e.x, e.y); return { lat: +la.toFixed(7), lon: +lo.toFixed(7), spread_m: +e.sd.toFixed(1) }; })() : null,
    fused_to_map_door_m: e ? +Math.hypot(e.x - door.x, e.y - door.y).toFixed(1) : null, stride_m: +strideNow().toFixed(3), stride_source: strideSource(),
    compass_raw_deg: S.headRaw == null ? null : Math.round(S.headRaw), compass_correction_deg: 0, compass_street_diff_logged: +CMP.off.toFixed(1),
    facing: facingCheck(door, e) };
  SES.at_door.push(s); if (G.active && G.att) G.att.at_door.push(s); persist();
  return s;
}

const CARD = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
const CARD_S = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const cardOf = h => CARD[Math.round(h / 45) % 8];
let segGrid = null;
function buildSegGrid() {
  segGrid = new Map();
  GD.streets.forEach(s => { for (let i = 1; i < s.pts.length; i++) {
    const [x0, y0] = s.pts[i - 1], [x1, y1] = s.pts[i], seg = { x0, y0, x1, y1, name: s.name, kind: s.kind };
    for (let gx = Math.floor(Math.min(x0, x1) / CELL); gx <= Math.floor(Math.max(x0, x1) / CELL); gx++)
      for (let gy = Math.floor(Math.min(y0, y1) / CELL); gy <= Math.floor(Math.max(y0, y1) / CELL); gy++) {
        const k = gx + "," + gy; if (!segGrid.has(k)) segGrid.set(k, []); segGrid.get(k).push(seg); } } });
}
function streetNear(x, y, maxD = 20, namedOnly = false) {
  if (!GD) return null; if (!segGrid) buildSegGrid();
  let best = null, bd = maxD;
  for (let gx = Math.floor((x - maxD) / CELL); gx <= Math.floor((x + maxD) / CELL); gx++)
    for (let gy = Math.floor((y - maxD) / CELL); gy <= Math.floor((y + maxD) / CELL); gy++) for (const s of segGrid.get(gx + "," + gy) || []) {
      if (namedOnly && (s.name === "footway" || s.name === s.kind)) continue;
      const vx = s.x1 - s.x0, vy = s.y1 - s.y0, L2 = vx * vx + vy * vy || 1, t = Math.max(0, Math.min(1, ((x - s.x0) * vx + (y - s.y0) * vy) / L2));
      const d = Math.hypot(x - s.x0 - t * vx, y - s.y0 - t * vy); if (d < bd) { bd = d; best = Object.assign({ d, brg: bearing(s.x0, s.y0, s.x1, s.y1) }, s); } }
  return best;
}
function learnCompass() {
  if (!PF.ready() || S.headRaw == null || stepHeads.length < 6) return;
  const last = stepHeads.slice(-6); if (Math.max(...last.map(v => Math.abs(norm180(v - last[5])))) > 12) return;  // only steady straight walking
  const e = PF.est(); if (e.sd > 8) return;
  const s = streetNear(e.x, e.y, 15); if (!s) return;
  let diff = norm180(S.headRaw - s.brg); if (Math.abs(diff) > 90) diff = norm180(diff - 180);
  if (Math.abs(diff) > 25) return;   // probably crossing or turning, not walking along it
  CMP.off += (CMP.n < 8 ? 0.25 : 0.05) * (diff - CMP.off); CMP.off = Math.max(-25, Math.min(25, CMP.off)); CMP.n++;
  if (CMP.n % 10 === 0) logEv("compass_correction", CMP.off.toFixed(1) + " deg from " + CMP.n + " steps along " + s.name);
}
// At a door you should be facing the shopfront: its inward direction is the opposite of the "out" arrow.
function facingCheck(door, e) {
  if (S.heading == null || !door.info) return null;
  const o = door.info.out, inward = bearing(0, 0, -o[0], -o[1]), err = norm180(S.heading - inward);
  const r = { heading_deg: Math.round(S.heading), shopfront_faces_deg: Math.round((inward + 180) % 360), off_by_deg: Math.round(err),
              verdict: Math.abs(err) <= 40 ? "facing this shopfront" : Math.abs(err) <= 120 ? "facing a different wall (door may be round the corner or on a side wall)" : "back to the shopfront" };
  if (e && Math.abs(err) <= 40) {   // where the line you're facing meets the shopfront
    const [a, b] = door.info.frontage, hx = Math.sin(rad(S.heading)), hy = Math.cos(rad(S.heading)), fx = b[0] - a[0], fy = b[1] - a[1];
    const den = hx * fy - hy * fx;
    if (Math.abs(den) > 1e-6) { const t = ((a[0] - e.x) * fy - (a[1] - e.y) * fx) / den;
      if (t > -1 && t < 15) { const px = e.x + t * hx, py = e.y + t * hy, f = door.info.fdir;
        r.facing_hits_shopfront_at_along_m = +((px - door.x) * f[0] + (py - door.y) * f[1]).toFixed(2); r.distance_to_shopfront_m = +t.toFixed(1); } }
  }
  if (e) { r.fused_along_m = +((e.x - door.x) * door.info.fdir[0] + (e.y - door.y) * door.info.fdir[1]).toFixed(2);
           r.fused_out_m = +((e.x - door.x) * door.info.out[0] + (e.y - door.y) * door.info.out[1]).toFixed(2); }
  return r;
}

// ================================================================ stride (no calibration, never from GPS)
// Average adult stride, adjusted for walking pace: quicker steps are usually longer
// (stride ~ 0.36 + 0.19 x steps per second, a common published fit). The only thing ever learnt is a small
// overall scale, and only from reliable evidence: the known distance between two surveyed doors you confirmed
// with I'M AT THE DOOR, walked fairly straight with no other position fix in between.
const stepHeads = [], stepTimes = [];
function cadence() {
  const now = Date.now(), r = stepTimes.filter(t => now - t < 6000);
  if (r.length < 5 || now - r[r.length - 1] > 1500) return null;
  const c = (r.length - 1) / ((r[r.length - 1] - r[0]) / 1000);
  return c > 1.0 && c < 3.0 ? c : null;
}
function strideNow() { const cad = cadence(), pace = cad ? Math.max(0.5, Math.min(0.9, 0.36 + 0.19 * cad)) : 0.70; return pace * (prefs.stride_scale || 1); }
const strideSource = () => "average, adjusted for walking pace" + (prefs.stride_scale_n ? `, scaled x${(prefs.stride_scale || 1).toFixed(2)} from ${prefs.stride_scale_n} door-to-door walk${prefs.stride_scale_n > 1 ? "s" : ""}` : "");
function onGps(p) {
  const t = Date.now(), c = p.coords;
  S.gps = { t, lat: c.latitude, lon: c.longitude, acc: c.accuracy, spd: c.speed, hdg: c.heading };
  rec("gps", [t, +c.latitude.toFixed(7), +c.longitude.toFixed(7), Math.round(c.accuracy * 10) / 10, c.speed == null ? null : +c.speed.toFixed(2), c.heading == null ? null : Math.round(c.heading)]);
  if (GD) { gpsMotion(S.gps); PF.gps(S.gps); }
}
function onStep(t) {
  S.steps++; rec("step", t); stepTimes.push(t); if (stepTimes.length > 30) stepTimes.shift();
  if (S.heading == null || !GD) return;
  PF.step(S.heading);
  stepHeads.push(S.heading); if (stepHeads.length > 12) stepHeads.shift();
  learnCompass(); cornerCheck();
}

// ================================================================ sensors and sound start (first tap)
function startSensors() {
  if (S.starting) { unlockAudio(); return S.starting; }
  // iPhone only shows the Motion & Orientation pop-up if we ask in the very same instant as the tap: ask FIRST.
  const ask = (E, k) => (typeof E !== "undefined" && typeof E.requestPermission === "function")
    ? E.requestPermission().then(r => { S.perm[k] = r; }, err => { S.perm[k] = "error: " + (err && err.message || err); })
    : Promise.resolve(S.perm[k] = "not needed");
  const pO = ask(window.DeviceOrientationEvent, "orient");
  unlockAudio();
  S.starting = pO.then(() => ask(window.DeviceMotionEvent, "motion")).then(afterPermission, afterPermission);
  return S.starting;
}
function afterPermission() {
  if (!S.started) {
    window.addEventListener("devicemotion", onMotion);
    window.addEventListener("deviceorientation", onOrient);
    window.addEventListener("deviceorientationabsolute", onOrientAbs);
    S.started = true; S.startT = Date.now();
  }
  logEv("permissions", JSON.stringify(S.perm));
}
// VoiceOver users hear the page instructions first (hidden for everyone else)
setTimeout(() => { const h = $("srIntro"); if (h) h.focus({ preventScroll: true }); }, 300);
// first tap anywhere unlocks sound and asks for compass and motion
document.addEventListener("click", function firstTap() { document.removeEventListener("click", firstTap, true); startSensors(); }, true);
async function keepAwake() { try { if ("wakeLock" in navigator && !(S.wake && !S.wake.released)) S.wake = await navigator.wakeLock.request("screen"); } catch (e) {} }
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { if (G.active) keepAwake(); } else if (G.active) logEv("page_hidden", ""); });
// ---- location: ask for it, say plainly why it is missing, and ask again when that can help (device-22)
// state: waiting (asked, nothing back yet) | ok | blocked (refused or switched off) | slow (allowed, but no position found yet)
const LOC = { state: "waiting", asked: 0, id: null, gen: 0, tries: 0 }, EARLY = [];
function locLog(type, detail) { if (cur()) logEv(type, detail); else EARLY.push([Date.now(), type, detail]); }   // a refusal can come before the session file exists
function locState(s) {
  if (LOC.state === s) return; LOC.state = s; locLog("location", s);
  if (s === "ok") { LOC.tries = 0; const t = $("toast"); if (LOC.told && t) t.style.display = "none"; LOC.told = false; return; }
  if (!myLL()) { if (!$("devScreen").classList.contains("on")) { refreshPins(true); locTell(); } else if (s === "blocked") say(locWords()); }
}
function askLocation(why) {
  if (!("geolocation" in navigator)) { setTimeout(() => locState("blocked"), 0); return; }
  if (LOC.id != null) { try { navigator.geolocation.clearWatch(LOC.id); } catch (e) {} }
  const gen = ++LOC.gen; LOC.asked = Date.now(); locLog("location_asked", why);
  LOC.id = navigator.geolocation.watchPosition(p => { if (gen !== LOC.gen) return; locState("ok"); onGps(p); },
    e => { if (gen !== LOC.gen) return; locLog("gps_error", e.code); if (e.code === 1) locState("blocked"); else if (!myLL()) locState("slow"); },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
}
const locLate = () => LOC.state === "waiting" && Date.now() - LOC.asked > 10000;      // 10 seconds with no answer: the question may still be on the screen
function askAgain(why) { if (!myLL() && (LOC.state === "blocked" || LOC.state === "slow" || locLate())) askLocation(why); }
function locWords() {
  if (LOC.state === "blocked") return "Location is off, so I can't find the doors near you. " + (/iPhone|iPad/.test(navigator.userAgent)
    ? "On your iPhone, open Settings, then Privacy and Security, then Location Services. Turn it on, then choose Safari Websites, and While Using the App. Then come back to this page. If Safari asks, choose Allow."
    : "Allow location for this website in your browser's settings, then come back to this page.");
  if (LOC.state === "slow") return "Your phone can't find where you are yet. It works best outdoors, away from tall buildings.";
  if (locLate()) return "Still waiting for your location. If your phone has asked to use your location, choose Allow.";
  return "Finding your position.";
}
const locShort = () => LOC.state === "blocked" ? "Location is off." : "Finding your position.";
// on the map: shown for looking at, and read out by VoiceOver (silent for everyone else)
function tellVO(text) { const L = $("gLive"); L.textContent = ""; setTimeout(() => { L.textContent = text; }, 60); }
function locTell() { LOC.told = true; toast(locWords(), 9000, true); tellVO(locWords()); }
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") askAgain("came back to the page"); });
let lateTold = false;      // the question is still unanswered after 10 seconds: say so once
setInterval(() => { if (!lateTold && locLate() && !myLL() && document.visibilityState === "visible" && !$("devScreen").classList.contains("on") && !$("instr").classList.contains("open")) { lateTold = true; locLog("location", "unanswered"); refreshPins(true); locTell(); } }, 1000);
setTimeout(() => askLocation("page opened"), 0);          // after the rest of the page's code is ready
idbReady.then(() => { if (!SES) newSession(); if (SES) SES.free.ev.push(...EARLY.splice(0)); });

// ================================================================ doors
function doorsList() {
  if (!GD) return [];
  return features.filter(f => GD.doors[f.properties.id]).map(f => {
    const p = f.properties, d = GD.doors[p.id];
    return { id: p.id, osm_id: p.osm_id, name: p.name, x: d.x, y: d.y, info: d, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0],
             method: p.method, confidence: p.confidence, colour: p.confidence_colour, status: p.status, street: p.street, building_type: p.building_type };
  });
}
function whereAmI() {
  if (PF.ready()) { const e = PF.est(); return { x: e.x, y: e.y, sd: e.sd }; }
  if (S.gps && O) { const [x, y] = ll2xy(S.gps.lat, S.gps.lon); return { x, y, sd: S.gps.acc }; }
  return null;
}
function nearest(n) {
  const me = whereAmI(); if (!me) return [];
  return doorsList().map(d => Object.assign(d, { dist: Math.hypot(d.x - me.x, d.y - me.y) })).sort((a, b) => a.dist - b.dist).slice(0, n);
}
const distTo = d => { const me = whereAmI(); return me ? Math.hypot(d.x - me.x, d.y - me.y) : null; };
function alongOf(d, e) { const f = d.info.fdir; return (e.x - d.x) * f[0] + (e.y - d.y) * f[1]; }
function sideOf(d, e) { const o = d.info.out; return (e.x - d.x) * o[0] + (e.y - d.y) * o[1]; }
function clockOf(rb) { const h = Math.round(((rb % 360) + 360) % 360 / 30) % 12; return h === 0 ? 12 : h; }
// where to aim: the pavement 1.5 m in front of the door; in the last 2 m, the door itself
function route(d, e) {
  const dist = Math.hypot(d.x - e.x, d.y - e.y), o = d.info.out;
  const ax = dist > 2 ? d.x + o[0] * 1.5 : d.x, ay = dist > 2 ? d.y + o[1] * 1.5 : d.y;
  return { mode: "direct", brg: bearing(e.x, e.y, ax, ay), dist };
}
// Pitch: facing the way to walk = 1760 Hz, facing away = 220 Hz (three octaves), smooth, most change near ahead.
function pitchFor(rb) { const t = Math.pow(Math.min(180, Math.abs(rb)) / 180, 0.7); return 1760 * Math.pow(220 / 1760, t); }
// Tick speed: a step quicker every 2 m over the last 30 m (0.48 s apart at 30 m+, 0.12 s under 2 m).
function tickGap(dist) { const band = Math.max(0, Math.min(15, Math.floor(dist / 2))); return Math.round(120 * Math.pow(480 / 120, band / 15)); }
// words for where something is, relative to the way you face
function sideWords(rb) { const a = Math.abs(rb), s = rb < 0 ? "left" : "right";
  if (a < 20) return "straight ahead"; if (a < 70) return "ahead on your " + s; if (a < 110) return "on your " + s; return "behind you, on your " + s; }
function steerWords(rb) { const a = Math.abs(rb), s = rb < 0 ? "left" : "right";
  if (a < 15) return "straight ahead"; if (a < 45) return "slightly " + s; if (a < 110) return "to your " + s; return "behind you"; }
function whereWords(me, d) {   // "ahead on your left" with a compass; "to the north-east" without
  const b = bearing(me.x, me.y, d.x, d.y);
  return S.heading == null || !compassLive() ? "to the " + cardOf(b) : sideWords(norm180(b - S.heading));
}


// ================================================================ the app's voice (works with the silent switch on)
// iPhone mutes web speech when the silent switch is on, but not sounds played like the ticks. So sentences are
// spoken from recorded clips (Piper TTS voice "cori", public domain; app/voice.json, made by scripts/76_voice_clips.py)
// played through the tick sound engine. Any sentence with a word that has no clip falls back to the phone's voice.
const VOICE = { clips: null, bufs: new Map(), srcs: [], gen: 0, endT: 0, pending: 0 };
// recorded voice switched off 2026-12-20 (user preferred the phone's own voice); clips not loaded
const vnorm = s => s.toLowerCase().replace(/&/g, " and ").replace(/[\u2019']/g, "").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/_/g, " ").replace(/\s+/g, " ").trim();
function numKeys(n) {   // 837 -> 800, and, 37 ; 1032 -> 1000, and, 32
  const out = []; if (n >= 10000) return null;
  if (n >= 1000) { out.push(String(Math.floor(n / 1000) * 1000)); n %= 1000; }
  if (n >= 100) { out.push(String(Math.floor(n / 100) * 100)); n %= 100; }
  if (n > 0) { if (out.length) out.push("and"); out.push(String(n)); } else if (!out.length) out.push("0");
  return out;
}
// text -> [{key} | {pause: seconds}], or null if something has no clip
function voicePlan(text) {
  const C = VOICE.clips; if (!C) return null;
  const words = [];   // {w, pause}
  for (const raw of text.split(/\s+/)) {
    if (!raw) continue;
    const p = /[.?!:]$/.test(raw) ? 0.28 : /,$/.test(raw) ? 0.14 : 0;
    const ws = vnorm(raw).split(" ").filter(Boolean);
    ws.forEach((w, i) => words.push({ w, pause: i === ws.length - 1 ? p : 0 }));
  }
  const plan = []; let i = 0;
  while (i < words.length) {
    let hit = 0;
    for (let n = Math.min(12, words.length - i); n >= 1; n--) { if (C[words.slice(i, i + n).map(x => x.w).join(" ")] != null) { hit = n; break; } }
    if (hit) { plan.push({ key: words.slice(i, i + hit).map(x => x.w).join(" ") }); i += hit; }
    else if (/^\d+$/.test(words[i].w)) {   // big numbers: build from parts, then "metres" as its own clip
      const ks = numKeys(+words[i].w); if (!ks || ks.some(k => C[k] == null)) return null;
      ks.forEach(k => plan.push({ key: k })); i += 1;
    } else return null;
    const pz = words[i - 1].pause; if (pz) plan.push({ pause: pz });
  }
  return plan;
}
async function voiceBuf(key) {
  if (VOICE.bufs.has(key)) return VOICE.bufs.get(key);
  const b64 = VOICE.clips[key], bin = atob(b64), a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  const buf = await new Promise((ok, no) => AC.decodeAudioData(a.buffer, ok, no));
  VOICE.bufs.set(key, buf); return buf;
}
function voiceStop() { VOICE.gen++; VOICE.srcs.forEach(s => { try { s.stop(); } catch (e) {} }); VOICE.srcs = []; VOICE.endT = 0; VOICE.pending = 0; }
// returns true if it will speak the sentence
function sayClips(text, interrupt, onDone) {
  if (!AC || !VOICE.clips) return false;
  const plan = voicePlan(text);
  if (!plan) { rec("speech", [Date.now(), "voice_missing", text]); return false; }
  if (interrupt) { voiceStop(); try { speechSynthesis.cancel(); } catch (e) {} }
  else if (VOICE.pending && VOICE.endT < AC.currentTime - 0.5) VOICE.pending = 0;   // a sentence whose end was never reported
  const gen = VOICE.gen; VOICE.pending++;
  SPEAKING = true; speakUntil = Math.max(speakUntil, Date.now()) + 1500 + text.length * 75;
  rec("said", [Date.now(), text, (interrupt ? "interrupting" : "queued") + " clips"]);
  if (AC.state !== "running") { try { AC.resume(); } catch (e) {} }
  Promise.all(plan.filter(p => p.key).map(p => voiceBuf(p.key))).then(bufs => {
    if (gen !== VOICE.gen) return;
    // wait for any button sound to finish, then follow on from the sentence before
    let t = Math.max(AC.currentTime + 0.03 + Math.max(0, ((S.sndBusyUntil || 0) - Date.now()) / 1000), VOICE.endT);
    const t0 = t; let k = 0, last = null;
    for (const p of plan) {
      if (p.pause) { t += p.pause; continue; }
      const s = AC.createBufferSource(), g = AC.createGain(); s.buffer = bufs[k++]; g.gain.value = 1.0;
      s.connect(g).connect(AC.destination); s.start(t); VOICE.srcs.push(s); last = s; t += s.buffer.duration - 0.02;
    }
    VOICE.endT = t; speakUntil = Date.now() + (t - AC.currentTime) * 1000 + 1500;
    setTimeout(() => { if (gen === VOICE.gen) rec("speech", [Date.now(), "start", text]); }, Math.max(0, (t0 - AC.currentTime) * 1000));
    const finish = () => { if (gen !== VOICE.gen) return; rec("speech", [Date.now(), "end", text]);
      VOICE.pending--; if (VOICE.pending <= 0) { VOICE.pending = 0; VOICE.srcs = []; SPEAKING = false; speechEndT = Date.now(); }
      if (onDone) { const f = onDone; onDone = null; f(); } };
    if (last) last.onended = finish; else finish();
  }).catch(e => { rec("speech", [Date.now(), "voice_error " + e, text]); VOICE.pending--; if (VOICE.pending <= 0) { VOICE.pending = 0; SPEAKING = false; } });
  return true;
}

// ================================================================ guiding
function startGuide(d) {
  const e = PF.ready() ? PF.est() : null;
  G = { active: true, door: d, t0: Date.now(), lastBand: null, arrived: false, introDone: false, minDist: Infinity,
        att: { log: { gps: [], step: [], hd: [], est: [], acc: [], rot: [], ev: [], said: [] }, at_door: [] } };
  G.att.meta = { id: "a" + Date.now(), started: new Date().toISOString(), build: BUILD,
    door: { id: d.id, osm_id: d.osm_id, name: d.name, lat: d.lat, lon: d.lon, method: d.method, confidence: d.confidence, status: d.status, building_type: d.building_type, frontage: d.info.frontage, out: d.info.out },
    start: { est: e ? { x: +e.x.toFixed(2), y: +e.y.toFixed(2), sd: +e.sd.toFixed(2) } : null, gps: S.gps ? { lat: S.gps.lat, lon: S.gps.lon, acc: S.gps.acc } : null,
             last_reset: PF.lastReset, steps_since_reset: PF.stepsSinceReset, cold_start: !(PF.lastReset && /^at_door/.test(PF.lastReset.why)) },
    stride_m: +strideNow().toFixed(3), stride_source: strideSource(), origin: O };
  logEv("guide_start", d.name); keepAwake();
  nextTick = 0; lastTickT = Date.now();
  say(`Guiding to ${d.name}.` + (PF.ready() ? "" : LOC.state === "waiting" && !locLate() ? " Finding your position." : " " + locWords()), true);
  clearInterval(loop); loop = setInterval(tickLoop, 100);
}
function intro() {
  const d = G.door, e = PF.est();
  say(`${Math.round(Math.hypot(d.x - e.x, d.y - e.y))} metres, ${whereWords(e, d)}.`, false);
}
function spokenUpdate() {
  if (!PF.ready()) { say(`${G.door.name}. ` + (LOC.state === "waiting" && !locLate() ? "Still finding your position." : locWords())); return; }
  const d = G.door, e = PF.est(), R = route(d, e);
  say(`${d.name}, ${Math.round(R.dist)} metres` + (S.heading == null ? "" : ", " + steerWords(norm180(R.brg - S.heading))) + ".");
  rec("hint", [Date.now(), +R.dist.toFixed(1), S.heading == null ? null : Math.round(S.heading)]);
}
function tickLoop() {
  if (!G.active) return;
  const now = Date.now(), d = G.door;
  if (!PF.ready()) {                       // no position yet: slow, steady ticks so it's never silent
    if (!SPEAKING && now + 100 >= nextTick) { if (nextTick < now - 50) nextTick = now; beep(440, 0.05, 0.4, Math.max(0, (nextTick - now) / 1000), "square", "tick finding_position"); lastTickT = now; nextTick += 1000; }
    return;
  }
  if (!G.introDone) { G.introDone = true; intro(); }
  const e = PF.est(), R = route(d, e), dist = R.dist;
  const rb = S.heading == null ? 0 : norm180(R.brg - S.heading);
  if (now - (G.lastEstRec || 0) > 1000) { G.lastEstRec = now; rec("est", [now, +e.x.toFixed(2), +e.y.toFixed(2), +e.sd.toFixed(2)]); }
  const moved = PF.stepsSinceReset > 2 || now - G.t0 > 8000;
  if (moved) G.minDist = Math.min(G.minDist, dist);
  if (G.arrived && dist > 4) { G.arrived = false; G.minDist = dist; logEv("arrival_undone", +dist.toFixed(1)); }
  if (!G.arrived && !SPEAKING && now + 100 >= nextTick) {
    if (nextTick < now - 50) nextTick = now;
    beep(pitchFor(rb), 0.07, 0.6, Math.max(0, (nextTick - now) / 1000), "triangle", "tick " + Math.round(rb) + "deg " + dist.toFixed(1) + "m gap" + tickGap(dist));
    lastTickT = now; nextTick += tickGap(dist);
  }
  const band = dist > 20 ? 99 : dist > 10 ? 20 : dist > 5 ? 10 : 5;
  if (G.lastBand == null) G.lastBand = band; else if (band < G.lastBand) { G.lastBand = band; say(`${d.name}, ${Math.round(dist)} metres.`, false); }
  // arrival: within 1.5 m, or you got within 3 m and are now walking away from it (you've reached and passed it)
  if (!G.arrived && moved) {
    if (dist < 1.5) arrive("within_1_5m", e, dist);
    else if (G.minDist < 3 && dist > G.minDist + 1.2) arrive("passed_closest_" + G.minDist.toFixed(1) + "m", e, dist);
  }
}
function arrive(why, e, dist) {
  G.arrived = true; const d = G.door; chime();
  setTimeout(() => say(`You've arrived at ${d.name}.`, false), 900);
  const [la, lo] = xy2ll(e.x, e.y);
  G.att.meta.arrival = { t: new Date().toISOString(), why, est: { x: +e.x.toFixed(2), y: +e.y.toFixed(2), lat: +la.toFixed(7), lon: +lo.toFixed(7), sd: +e.sd.toFixed(2) },
    est_to_map_door_m: +dist.toFixed(2), est_along_m: +alongOf(d, e).toFixed(2), est_out_m: +sideOf(d, e).toFixed(2), heading: S.heading, steps_since_reset: PF.stepsSinceReset,
    gps: S.gps ? { lat: S.gps.lat, lon: S.gps.lon, acc: S.gps.acc, age_s: (Date.now() - S.gps.t) / 1000 } : null };
  logEv("arrived", why);
}
function endAttempt(outcome) {
  clearInterval(loop); loop = null;
  if (G.att) { G.att.meta.result = Object.assign({ t: new Date().toISOString() }, outcome); G.att.meta.ended = new Date().toISOString();
    SES.attempts.push(Object.assign({}, G.att.meta, { log: G.att.log, at_door: G.att.at_door })); }
  G = { active: false }; persist();
}
// Watchdog: while guiding, a tick at least every 3 s unless speaking or arrived. If not, restart the sound.
setInterval(() => {
  if (!G.active) return;
  if (!loop) { loop = setInterval(tickLoop, 100); logEv("watchdog", "guide loop restarted"); }
  if (SPEAKING || G.arrived) return;
  const now = Date.now(), quiet = now - Math.max(lastTickT, speechEndT);
  if (quiet > 3000) {
    rec("snd", [now, "watchdog_restart", 0, AC ? AC.state : "no_audio"]); logEv("watchdog_audio_restart", { quiet_ms: quiet, audio: AC ? AC.state : null });
    try { if (!AC) unlockAudio(); else if (AC.state !== "running") AC.resume(); } catch (e) {}
    try { if (silentEl && silentEl.paused) { const pr = silentEl.play(); if (pr && pr.catch) pr.catch(() => {}); } } catch (e) {}
    nextTick = 0; lastTickT = now;
  } else if (audioFrozen()) { logEv("watchdog_audio_rebuilt", "clock stopped"); newAudio();
  } else if (AC && AC.state !== "running" && now - speechEndT > 500) { try { AC.resume(); } catch (e) {} }
}, 1000);

// ================================================================ I'M AT THE DOOR (ground truth)
// Called with the door you confirmed. You are standing at its real door.
function pullTo(x, y, sd, why) {   // move the position guesses towards a known place
  if (!PF.ready()) { PF.init(x, y, sd, why, 6); return; }
  let tot = 0; const g = PF.P.map(p => { const v = p.w * Math.exp(-0.5 * ((p.x - x) ** 2 + (p.y - y) ** 2) / (sd * sd)); tot += v; return v; });
  if (tot > 1e-6) { PF.P.forEach((p, i) => p.w = g[i] + 1e-12); PF.norm(); PF.resample(); } else PF.init(x, y, sd, why, 6);
  PF.stepsSinceReset = 0; PF.U = [0, 0]; PF.Dused = [0, 0]; PF.lastReset = { t: Date.now(), why }; logEv("reset", why);
}
function refineStride(d) {
  const prev = SES.lastTruth;
  const info = { from: prev && prev.name, to: d.name };
  SES.lastTruth = { id: d.id, name: d.name, x: d.x, y: d.y, survey: d.method === "survey", t: Date.now() };
  if (!prev || !prev.survey || d.method !== "survey" || prev.id === d.id) return;
  if (!PF.lastReset || !/^at_door/.test(PF.lastReset.why) || Date.now() - prev.t > 15 * 60000) return;   // a corner fix in between, or too long ago
  const n = PF.U ? Math.hypot(PF.U[0], PF.U[1]) : 0, steps = PF.stepsSinceReset;
  if (steps < 12 || n / steps < 0.9) { logEv("stride_check_skipped", Object.assign(info, { steps, straightness: steps ? +(n / steps).toFixed(2) : 0 })); return; }
  const walked = Math.hypot(PF.Dused[0], PF.Dused[1]), truth = Math.hypot(d.x - prev.x, d.y - prev.y), ratio = truth / walked;
  Object.assign(info, { steps, walked_m: +walked.toFixed(1), true_m: +truth.toFixed(1), ratio: +ratio.toFixed(3) });
  if (ratio < 0.7 || ratio > 1.4) { logEv("stride_check_rejected", info); return; }
  prefs.stride_scale = Math.max(0.8, Math.min(1.25, (prefs.stride_scale || 1) * (1 + 0.3 * (ratio - 1)))); prefs.stride_scale_n = (prefs.stride_scale_n || 0) + 1; savePrefs();
  logEv("stride_refined", Object.assign(info, { new_scale: +prefs.stride_scale.toFixed(3) }));
}
function atDoorConfirmed(d) {
  const guided = G.active ? G.door : null;
  const s = snapshot(d, guided ? "at_door_confirmed_during_guidance" : "at_door_confirmed");
  Object.assign(s, { ground_truth: true, build: BUILD, guided_to: guided ? { id: guided.id, name: guided.name } : null, same_as_guided: guided ? guided.id === d.id : null,
    orientation: { alpha: S.alpha == null ? null : Math.round(S.alpha), beta: S.tilt ? S.tilt[0] : null, gamma: S.tilt ? S.tilt[1] : null, compass: S.heading == null ? null : Math.round(S.heading), compass_acc: S.headAcc },
    door_estimate: { lat: d.lat, lon: d.lon, method: d.method, confidence: d.confidence, status: d.status, building_type: d.building_type, frontage: d.info.frontage, out: d.info.out, survey: d.method === "survey" },
    arrival_chime: guided && G.att.meta.arrival ? G.att.meta.arrival : null });
  persist();
  refineStride(d);
  if (G.active) endAttempt({ outcome: "user_at_door", door_id: d.id, door_name: d.name, same_as_target: guided.id === d.id });
  // you're at this door: use it to correct the position (firmly if the door was surveyed, gently if it's an estimate)
  const o = d.info.out;
  pullTo(d.x + o[0] * 0.8, d.y + o[1] * 0.8, d.method === "survey" ? 1.5 : 4, "at_door: " + d.name);
}

// ================================================================ the device: BACK, MAIN, NEXT
const DEV = { state: "idle", list: [], idx: 0 };   // state: idle | guiding | pick. Doors to guide to are chosen on the map only (device-23)
function devLog(what) { rec("btn", [Date.now(), what, DEV.state]); }
function clickSnd() { beep(1800, 0.012, 0.25, 0, "square", "press_click"); }
// Sound plan: press = click; double = 2 equal beeps; triple = 3 equal beeps; hold = 1 long low tone.
// Rising/falling two-note sounds are kept free for corners (right/left); the rising three-note chime means only "arrived".
function holdSnd() { beep(392, 0.3, 0.35, 0, "sine", "hold_confirm"); }
function doubleSnd() { beep(1047, 0.05, 0.3, 0, "sine", "double_confirm"); beep(1047, 0.05, 0.3, 0.09, "sine", "double_confirm"); }
function tripleSnd() { [0, 0.09, 0.18].forEach(t => beep(1047, 0.05, 0.3, t, "sine", "triple_confirm")); }
function noPosition() { askAgain("button"); if (LOC.state !== "ok" && (LOC.state !== "waiting" || locLate())) { say(locWords()); return; } say(GD ? "Finding your position. Try again in a moment." : "Still loading the map. Try again in a moment."); }
function mainClick() {
  if (DEV.state === "pick") { const d = DEV.list[DEV.idx]; DEV.state = "idle"; atDoorConfirmed(d); say(`Saved: at ${d.name}.`); return; }
  if (DEV.state === "guiding") { spokenUpdate(); return; }
  if (!whereAmI()) askAgain("button");
  say(whereWords2());                                    // not guiding: where you are (the same as pressing twice)
}
// MAIN twice when not guiding: which way you face, the named roads beside you, and the nearest corner.
const properName = s => s.name !== s.kind && s.name !== "footway";
function clearView(x0, y0, x1, y1) {   // no building between you and the road (if you seem to be inside one, start from its edge)
  const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0)); let out = false;
  for (let i = 0; i < n; i++) { const b = inBuilding(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n); if (!b) out = true; else if (out) return false; }
  return true;
}
function roadsAround(me, maxD = 40) {   // nearest point of each named road in clear view, nearest first
  const best = {};
  GD.streets.forEach(s => { if (!properName(s)) return;
    for (let i = 1; i < s.pts.length; i++) {
      const [x0, y0] = s.pts[i - 1], [x1, y1] = s.pts[i], vx = x1 - x0, vy = y1 - y0;
      const t = Math.max(0, Math.min(1, ((me.x - x0) * vx + (me.y - y0) * vy) / (vx * vx + vy * vy || 1))), x = x0 + t * vx, y = y0 + t * vy, d = Math.hypot(x - me.x, y - me.y);
      if (d <= maxD && (!best[s.name] || d < best[s.name].d) && clearView(me.x, me.y, x, y)) best[s.name] = { name: s.name, d, x, y };
    } });
  return Object.values(best).sort((a, b) => a.d - b.d);
}
const joinNames = L => L.length < 2 ? L.join("") : L.slice(0, -1).join(", ") + " and " + L[L.length - 1];
// A well-known landmark very near you and in clear view: the one you face if there is one, else the nearest.
const LANDMARK_M = 50;
function landmarkNear(me, h) {
  const L = (GD.landmarks || []).map(m => {
    const P = m.pts, n = P.length, inside = n > 2 && inPoly(me.x, me.y, P);
    let d = Infinity, nx = 0, ny = 0;           // nearest point of its outline
    for (let i = 0; i < n; i++) { const [x0, y0] = P[i], [x1, y1] = P[(i + 1) % n], vx = x1 - x0, vy = y1 - y0,
      t = Math.max(0, Math.min(1, ((me.x - x0) * vx + (me.y - y0) * vy) / (vx * vx + vy * vy || 1))), x = x0 + t * vx, y = y0 + t * vy, q = Math.hypot(x - me.x, y - me.y);
      if (q < d) { d = q; nx = x; ny = y; } }
    const cx = P.reduce((s, p) => s + p[0], 0) / n, cy = P.reduce((s, p) => s + p[1], 0) / n;
    const mid = d < 40 ? bearing(me.x, me.y, nx, ny) : bearing(me.x, me.y, cx, cy);
    const span = P.map(p => norm180(bearing(me.x, me.y, p[0], p[1]) - mid));
    const rb = h == null ? null : norm180(h - mid);      // how far your facing is from it, and whether that's within its width
    const see = (x, y) => { const q = Math.hypot(x - me.x, y - me.y), k = Math.max(0, q - 2) / (q || 1); return clearView(me.x, me.y, me.x + (x - me.x) * k, me.y + (y - me.y) * k); };   // stop just short of its own wall
    const clear = inside || d <= LANDMARK_M && (see(nx, ny) || P.some(p => Math.hypot(p[0] - me.x, p[1] - me.y) <= LANDMARK_M + 20 && see(p[0], p[1])));   // any corner of it in clear view will do
    return { name: m.name, clear, d: inside ? 0 : d, rb: rb == null ? null : -rb, ahead: rb != null && rb > Math.min(...span) - 20 && rb < Math.max(...span) + 20 };
  }).filter(m => m.d <= LANDMARK_M && m.clear).sort((a, b) => a.d - b.d);
  return L.find(m => m.ahead) || L[0] || null;
}
// Shops and places around you in clear view, for where there's no named road.
function shopsAround(me, h, skip) {
  const near = doorsList().map(d => ({ name: d.name, x: d.x, y: d.y, d: Math.hypot(d.x - me.x, d.y - me.y) })).filter(s => s.d <= 60 && s.name !== skip).sort((a, b) => a.d - b.d);
  const out = {}, unsure = Math.max(3, me.sd);
  for (const s of near) {
    if (s.d < unsure) { if (!out.at) out.at = s.name; continue; }
    const k = (s.d - 2) / s.d; if (!clearView(me.x, me.y, me.x + (s.x - me.x) * k, me.y + (s.y - me.y) * k)) continue;   // stop just short of its own wall
    if (h == null) { if (!out.at) out.at = s.name; break; }
    const rb = norm180(bearing(me.x, me.y, s.x, s.y) - h), a = Math.abs(rb), side = a <= 35 ? "ahead" : a >= 55 && a <= 125 && s.d <= 30 ? (rb < 0 ? "left" : "right") : null;
    if (side && !out[side]) out[side] = s.name;
  }
  return out;
}
const sentence = s => s[0].toUpperCase() + s.slice(1);
const about = d => d < 30 ? "" : `, about ${Math.round(d / 10) * 10} metres`;
const quarter = rb => { const a = Math.abs(rb); return a < 45 ? "in front of you" : a > 135 ? "behind you" : rb < 0 ? "on your left" : "on your right"; };
function whereWords2() {
  const facing = S.heading != null && compassLive() ? `You are facing ${cardOf(S.heading)}.` : "I don't know which way you're facing yet.";
  const me = GD && whereAmI(); if (!me || me.sd > 40) return facing + (LOC.state === "blocked" ? " " + locWords() : " Still finding your position.");
  const out = [], known = S.heading != null && compassLive(), used = {};
  const mark = landmarkNear(me, known ? S.heading : null), roads = roadsAround(me), shops = roads.length ? {} : shopsAround(me, known ? S.heading : null, mark && mark.name);
  // which way you face, towards something you'd know if there is one
  let first = facing;
  if (mark && mark.d < 3) first += ` You are at ${mark.name}.`;
  else if (mark && mark.ahead) first = `You are facing ${cardOf(S.heading)}, towards ${mark.name}${about(mark.d)}.`;
  else { if (shops.ahead) first = `You are facing ${cardOf(S.heading)}, towards ${shops.ahead}.`;
    if (mark) first += known ? ` ${sentence(mark.name)} is ${sideWords(mark.rb)}${about(mark.d)}.` : ` You are near ${mark.name}${about(mark.d)}.`; }
  roads.forEach((r, i) => {
    // too close to its centre line to be sure which side of it you are on: say you're on it rather than guess
    if (r.d < Math.max(3, me.sd)) { if (i === 0) { out.push(`You are on ${r.name}.`); } return; }
    if (!known) { if (i === 0) out.push(`You are near ${r.name}.`); return; }
    const rb = norm180(bearing(me.x, me.y, r.x, r.y) - S.heading), a = Math.abs(rb);
    const side = quarter(rb);
    if (used[side] || (i > 0 && (a < 45 || a > 135))) return;      // one road per side; ahead or behind only if it's the nearest
    used[side] = true; out.push(`${r.name} is ${side}.`);
  });
  if (!roads.length) {
    if (shops.at) out.push(`You are outside ${shops.at}.`);
    if (shops.left) out.push(`${shops.left} is on your left.`); if (shops.right) out.push(`${shops.right} is on your right.`);
  }
  out.unshift(first);
  if (out.length === 1 && !mark && !shops.ahead) out.push("No named road beside you.");
  const js = GD.junctions.map(j => ({ names: j.names.filter(n => !/^unnamed /.test(n)), x: j.x, y: j.y, d: Math.hypot(j.x - me.x, j.y - me.y) })).filter(j => j.names.length > 1).sort((a, b) => a.d - b.d);
  if (js.length && js[0].d <= 300) { const j = js[0];
    if (j.d < Math.max(3, me.sd)) out.push(`You are at the corner of ${joinNames(j.names)}.`);     // too close to say which way it is
    else out.push(`Nearest corner is ${joinNames(j.names)}, ${Math.round(j.d)} metres` + (known ? `, ${quarter(norm180(bearing(me.x, me.y, j.x, j.y) - S.heading))}.` : ".")); }
  return out.join(" ");
}
function mainDouble() {   // which way am I facing?
  if (!G.active) { say(whereWords2()); return; }
  if (S.heading == null || !compassLive()) { say("I don't know which way you're facing yet."); return; }
  if (DEV.state === "guiding" && G.active && PF.ready()) {
    const d = G.door, e = PF.est(), rb = norm180(bearing(e.x, e.y, d.x, d.y) - S.heading);
    say(`${d.name}, ${clockOf(rb)} o'clock, ${Math.round(Math.hypot(d.x - e.x, d.y - e.y))} metres.`);
  } else say(`Facing ${cardOf(S.heading)}.`);
}
function mainHold() {
  if (DEV.state === "guiding") { endAttempt({ outcome: "stopped" }); DEV.state = "idle"; say("Guidance stopped."); return; }
  if (DEV.state === "pick") { DEV.state = DEV.before || "idle"; say("Cancelled."); return; }
  say("Map."); showMap();
}
function move(k) {
  if (DEV.state !== "pick") return;                    // NEXT and BACK only choose which door you are at (otherwise just the click)
  { const n = DEV.list.length; if (!n) return; DEV.idx = (DEV.idx + k + n) % n; }
  const d = DEV.list[DEV.idx]; say(d.name);
}
function atDoorStart(quiet) {     // quiet: VoiceOver reads the list itself
  DEV.before = DEV.state === "pick" ? DEV.before : DEV.state;
  let L = nearest(8);
  if (G.active && G.door) L = [G.door].concat(L.filter(x => x.id !== G.door.id)).slice(0, 8);
  if (!L.length) { noPosition(); return; }
  DEV.state = "pick"; DEV.list = L; DEV.idx = 0;
  if (!quiet) say("Which door? " + L.slice(0, 4).map(d => d.name).join(". ") + ".");
}
// press patterns: click, MAIN double-click, NEXT triple-click, hold 1.5 s
const HOLD_MS = 1500, MULTI_MS = 380, TRIPLE_GAP = 450;
const P = { MAIN: {}, NEXT: {}, BACK: {} }; let mainN = 0, mainT = null, nextChain = [], nextSaved = null;
function pressDown(name) {
  const p = P[name]; p.fired = false; clearTimeout(p.hold); clickSnd(); flashLed();
  p.hold = setTimeout(() => { p.fired = true; holdSnd(); devLog(name + "_hold"); if (name === "MAIN") mainHold(); }, HOLD_MS);
}
function pressUp(name, cancelled) {
  const p = P[name]; clearTimeout(p.hold); if (p.fired || cancelled) return;
  if (name === "MAIN") { mainN++; clearTimeout(mainT); mainT = setTimeout(() => { const n = mainN; mainN = 0;
    if (n >= 2) { doubleSnd(); devLog("MAIN_double"); mainDouble(); } else { devLog("MAIN_click"); mainClick(); } }, MULTI_MS); return; }
  if (name === "NEXT") {
    const now = Date.now(); if (!nextChain.length || now - nextChain[nextChain.length - 1] > TRIPLE_GAP) { nextChain = []; nextSaved = { state: DEV.state, list: DEV.list, idx: DEV.idx }; }
    nextChain.push(now);
    if (nextChain.length === 3) { nextChain = []; Object.assign(DEV, nextSaved); tripleSnd(); devLog("NEXT_triple"); atDoorStart(); return; }
    devLog("NEXT_click"); move(1); return;
  }
  devLog("BACK_click"); move(-1);
}
function bindButton(el, name) {
  let down = false, lastDown = 0;
  const look = on => el.classList.toggle("pressed", on);
  el.addEventListener("pointerdown", e => { e.preventDefault(); down = true; lastDown = Date.now(); try { el.setPointerCapture(e.pointerId); } catch (x) {} look(true); pressDown(name); });
  el.addEventListener("pointerup", () => { if (!down) return; down = false; look(false); pressUp(name, false); });
  el.addEventListener("pointercancel", () => { if (!down) return; down = false; look(false); pressUp(name, true); });
  // VoiceOver double-tap and keyboards send a plain click with no pointer press
  el.addEventListener("click", e => { e.preventDefault(); if (Date.now() - lastDown < 800) return; look(true); setTimeout(() => look(false), 120); pressDown(name); pressUp(name, false); });
  el.addEventListener("contextmenu", e => e.preventDefault());
}
function flashLed() { const l = $("dLed"); if (!l) return; l.classList.add("blink"); setTimeout(() => l.classList.remove("blink"), 120); }
function mapBtnState() { const b = $("dMapBtn"); if (b) b.hidden = !!(G.active || DEV.state === "pick"); }   // no map while guiding (device emulation)
setInterval(() => { const l = $("dLed"); if (!l) return; l.className = "led " + (G.active ? (PF.ready() ? "guiding" : "finding") : DEV.state === "pick" ? "pick" : ""); mapBtnState(); }, 300);

// ================================================================ screens
function showDevice() { $("mapScreen").setAttribute("aria-hidden", "true"); $("mapScreen").inert = true; $("devScreen").classList.add("on"); $("devScreen").removeAttribute("aria-hidden"); closeCard(); voDraw(); setTimeout(() => $("voTitle").focus({ preventScroll: true }), 50); }

// ================================================================ VoiceOver: a plain button for each action
// The picture of the device is for looking at and touching. VoiceOver gets these instead (hidden from view, like the door
// list on the map). They call the same functions as the presses, so both ways always do the same thing.
let voWait = null;
function voDraw() {
  if (voWait) return;                                     // still speaking after a press: leave the buttons where they are for now
  const pick = DEV.state === "pick", on = !!(G.active || pendingStart), box = $("voPick");
  $("voMain").hidden = pick; box.hidden = !pick;
  $("voDoor").hidden = $("voStop").hidden = $("voAt").hidden = $("voHelp").hidden = !on;   // not guiding: only Where am I, Map, and Export after a walk
  const key = pick ? DEV.list.map(d => d.id).join(",") : ""; if (box.dataset.key === key) return; box.dataset.key = key;
  const L = $("voDoors"); L.textContent = "";
  if (pick) DEV.list.forEach(d => { const b = document.createElement("button"); b.className = "sr"; b.textContent = d.name;
    b.onclick = () => voPress("saved", () => { if (DEV.state !== "pick") return; const i = DEV.list.findIndex(x => x.id === d.id); if (i < 0) return; DEV.idx = i; mainClick(); voThen("voTitle"); }); L.appendChild(b); });
}
function voPress(what, f) { if (voWait) return; beginNow(); clickSnd(); flashLed(); devLog("vo_" + what); f(); mapBtnState(); voDraw(); }
// a button that disappears once pressed: wait for the app to finish speaking, then change the buttons and move VoiceOver
function voThen(id) {
  const t0 = Date.now(); clearInterval(voWait);
  voWait = setInterval(() => { const t = Date.now() - t0; if (t < 300 || SPEAKING && t < 4000) return;
    clearInterval(voWait); voWait = null; voDraw(); if ($("devScreen").classList.contains("on")) $(id).focus({ preventScroll: true }); }, 100);
}
$("voDoor").onclick = () => voPress("where_is_door", () => { if (G.active) spokenUpdate(); });
$("voWhere").onclick = () => voPress("where_am_i", () => say(whereWords2()));
$("voAt").onclick = () => voPress("at_door", () => { atDoorStart(true); if (DEV.state === "pick") { voDraw(); setTimeout(() => $("voPickTitle").focus({ preventScroll: true }), 50); } });
$("voStop").onclick = () => voPress("stop", () => { if (DEV.state === "guiding") { mainHold(); voThen("voTitle"); } });
$("voCancel").onclick = () => voPress("cancel", () => { if (DEV.state === "pick") { mainHold(); voThen("voTitle"); } });
$("voHelp").onclick = () => { $("dHelp").classList.add("open"); $("devScreen").inert = true; setTimeout(() => $("dHelpTitle").focus(), 50); };
function closeHelp() { $("dHelp").classList.remove("open"); $("devScreen").inert = false; setTimeout(() => $("voHelp").focus({ preventScroll: true }), 50); }
$("dHelpClose").onclick = $("dHelpTop").onclick = closeHelp;
document.addEventListener("keydown", e => { if (e.key === "Escape" && $("dHelp").classList.contains("open")) closeHelp(); });
setInterval(() => { if ($("devScreen").classList.contains("on")) voDraw(); }, 300);
function showMap() { if (pendingStart) { clearTimeout(pendingStart.h); pendingStart = null; } $("devScreen").classList.remove("on"); $("devScreen").setAttribute("aria-hidden", "true"); $("mapScreen").removeAttribute("aria-hidden"); $("mapScreen").inert = false; DEV.state = "idle"; refreshPins(true); setTimeout(() => $("srIntro").focus({ preventScroll: true }), 50); }
bindButton($("dMain"), "MAIN"); bindButton($("dNext"), "NEXT"); bindButton($("dBack"), "BACK");

// ---- map: vector map (sharp at every zoom, rotates with two fingers). OpenStreetMap data via OpenFreeMap.
const map = new maplibregl.Map({ container: "map", style: "https://tiles.openfreemap.org/styles/liberty", center: [AREAS[AREA].lon, AREAS[AREA].lat], zoom: 17, minZoom: 4, maxZoom: 22,
  pitchWithRotate: false, touchPitch: false, maxPitch: 0, attributionControl: { compact: true } });
map.touchZoomRotate.enableRotation(); map.dragRotate.enable(); map.keyboard.enable();
map.addControl(new maplibregl.NavigationControl({ showZoom: false, visualizePitch: false }), "top-left");   // compass: tap to turn north up again
map.getCanvas().setAttribute("aria-hidden", "true");
document.querySelectorAll("#map .maplibregl-ctrl-top-left button").forEach(b => { b.setAttribute("aria-hidden", "true"); b.tabIndex = -1; });   // turning the map is for looking at
const pins = {}; let sel = null, meDot = null, centred = false, styleReady = false;
map.on("load", () => { styleReady = true;
  map.addSource("acc", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addLayer({ id: "acc", type: "fill", source: "acc", paint: { "fill-color": "#0a5bd3", "fill-opacity": 0.1 } });
  map.addLayer({ id: "acc-line", type: "line", source: "acc", paint: { "line-color": "#0a5bd3", "line-width": 1 } });
  // The background's raised 3D buildings lean away from their true footprint, and its own shop icons sit
  // at rough points inside shops, not at doors. Both made correct pins look misplaced, so drop them.
  ["building-3d", "poi_r20", "poi_r7", "poi_r1"].forEach(id => { if (map.getLayer(id)) map.removeLayer(id); });
  // the background's flat buildings only showed when zoomed out (3D took over closer in): show them flat at every zoom, everywhere
  if (map.getLayer("building")) {
    map.setLayerZoomRange("building", 13, 24); map.setPaintProperty("building", "fill-color", "#d6cfc7"); map.setPaintProperty("building", "fill-outline-color", "#8c8178");
    map.addLayer({ id: "building-line", type: "line", source: "openmaptiles", "source-layer": "building", minzoom: 15,
      paint: { "line-color": "#8c8178", "line-width": ["interpolate", ["linear"], ["zoom"], 16, 0.5, 20, 1.5] } }, "building");
    map.moveLayer("building-line", map.getLayer("boundary_3") ? "boundary_3" : undefined);
  }
  ourBuildings(); });
// Draw the same OpenStreetMap building outlines the door estimates were made from, flat, so every pin sits on its wall.
let bldFor = null;
function ourBuildings() {
  if (!styleReady || bldFor === GUIDE_AREA) return; if (!GD) { setTimeout(ourBuildings, 200); return; }
  bldFor = GUIDE_AREA;
  const fc = { type: "FeatureCollection", features: GD.buildings.map(r => ({ type: "Feature", properties: {},
    geometry: { type: "Polygon", coordinates: [r.map(([x, y]) => { const ll = xy2ll(x, y); return [ll[1], ll[0]]; })] } })) };
  if (map.getSource("osm-bld")) { map.getSource("osm-bld").setData(fc); return; }   // the other area's guidance data was loaded
  map.addSource("osm-bld", { type: "geojson", data: fc });
  const below = map.getLayer("boundary_3") ? "boundary_3" : undefined;
  map.addLayer({ id: "osm-bld-fill", type: "fill", source: "osm-bld", paint: { "fill-color": "#d6cfc7" } }, below);
  map.addLayer({ id: "osm-bld-line", type: "line", source: "osm-bld", paint: { "line-color": "#8c8178", "line-width": ["interpolate", ["linear"], ["zoom"], 16, 0.5, 20, 1.5] } }, below);
}
// Where you are, in latitude/longitude (works in either area, whichever area's guidance data is loaded)
function myLL() {
  if (PF.ready() && O) { const e = PF.est(), ll = xy2ll(e.x, e.y); return { lat: ll[0], lon: ll[1] }; }
  if (S.gps) return { lat: S.gps.lat, lon: S.gps.lon };
  return null;
}
function llDist(a, lat, lon) { return Math.hypot((lat - a.lat) * 110540, (lon - a.lon) * 111320 * Math.cos(a.lat * Math.PI / 180)); }
function llWhere(a, lat, lon) { const b = bearing(0, 0, (lon - a.lon) * 111320 * Math.cos(a.lat * Math.PI / 180), (lat - a.lat) * 110540);
  return S.heading == null || !compassLive() ? "to the " + cardOf(b) : sideWords(norm180(b - S.heading)); }
function distWords(m) { return m < 1000 ? `${Math.round(m)} metres` : `${(m / 1000).toFixed(1)} kilometres`; }
function pinMeta(f) { const me = myLL(); if (!me) return ""; const [lon, lat] = f.geometry.coordinates; return `${distWords(llDist(me, lat, lon))}, ${llWhere(me, lat, lon)}`; }
function pinLabel(f) { const m = pinMeta(f); return m ? `${f.properties.name}, ${m}` : f.properties.name; }
function drawPins() {
  features.forEach(f => {
    const p = f.properties, el = document.createElement("div");
    // The pins are for looking at. VoiceOver uses the door list instead (nearest first, wherever the map is).
    el.className = "pin"; el.setAttribute("aria-hidden", "true"); el.innerHTML = "<span></span>";
    el.addEventListener("click", ev => { ev.stopPropagation(); openCard(f, false); });
    const m = new maplibregl.Marker({ element: el }).setLngLat(f.geometry.coordinates).addTo(map);
    pins[p.id] = { m, f, el };
  });
  refreshPins(true);
}
// VoiceOver door list: the doors within 800 m of you, nearest first, whatever part of the map is on screen.
// The order only changes once you have moved 10 m, and each door keeps its own button, so location wobble
// doesn't move VoiceOver off the door it is on.
const SR_MAX = 800, SR_MOVE = 10; let lastOrder = null, lastOrderAt = null;
function refreshPins(force) {
  const box = $("srList"); if (!box) return;
  const me = myLL();
  let list = [];
  if (me) list = features.map(f => ({ f, dist: llDist(me, f.geometry.coordinates[1], f.geometry.coordinates[0]) })).filter(x => x.dist <= SR_MAX).sort((a, b) => a.dist - b.dist);
  const order = !me ? "none " + locWords() : list.map(x => x.f.properties.id).join(",");
  const inList = box.contains(document.activeElement);
  const moved = !me || !lastOrderAt || llDist(lastOrderAt, me.lat, me.lon) >= SR_MOVE;
  const hadNone = String(lastOrder).startsWith("none"), onTry = document.activeElement && document.activeElement.id === "locTry";
  if (force || (order !== lastOrder && (!inList || hadNone) && moved)) {
    lastOrder = order; lastOrderAt = me; const have = {};
    if (!me) { locBox(box); if (sel) $("cMeta").textContent = locShort(); return; }
    [...box.children].forEach(n => { if (n.dataset.id && list.some(x => x.f.properties.id === n.dataset.id)) have[n.dataset.id] = n; else n.remove(); });
    if (!list.length) { const t = document.createElement("p"); t.textContent = "No doors within 800 metres of you."; box.appendChild(t); }
    list.forEach(({ f }, i) => { let b = have[f.properties.id];
      if (!b) { b = document.createElement("button"); b.className = "sr"; b.dataset.id = f.properties.id; b.addEventListener("click", () => openCard(f, true)); }
      if (box.children[i] !== b) box.insertBefore(b, box.children[i] || null); });
  }
  if (me && onTry && box.querySelector("button")) setTimeout(() => { const b = box.querySelector("button"); if (b) b.focus({ preventScroll: true }); }, 50);   // the "try again" button has gone: go to the nearest door
  box.querySelectorAll("button").forEach(b => { const q = pins[b.dataset.id]; const t = q && pinLabel(q.f); if (t && b.textContent !== t) b.textContent = t; });
  if (sel) { $("cMeta").textContent = pinMeta(sel) || locShort(); guideLabel(); }
}
// No location yet: the reason in plain words, and a button to ask again (both stay in place, so VoiceOver isn't moved)
function locBox(box) {
  [...box.children].forEach(n => { if (n.id !== "locMsg" && n.id !== "locTry") n.remove(); });
  let p = $("locMsg"), b = $("locTry"); const words = locWords(), stuck = LOC.state !== "waiting" || locLate();
  if (!p || !p.isConnected) { p = document.createElement("p"); p.id = "locMsg"; box.insertBefore(p, box.firstChild); }
  const full = words + (stuck ? "" : " The doors near you will be listed here, nearest first."); if (p.textContent !== full) p.textContent = full;
  if (stuck && (!b || !b.isConnected)) { b = document.createElement("button"); b.id = "locTry"; b.className = "sr"; b.textContent = "Try location again"; b.onclick = tryLocation; box.appendChild(b); }
}
// first press asks again; if that is refused too, the next press reloads the page, because Safari may need that before it will ask
function tryLocation() {
  if (LOC.tries++ && LOC.state === "blocked") { persist(); location.reload(); return; }
  const was = LOC.state; askLocation("try again"); tellVO("Trying again.");
  setTimeout(() => { if (!myLL() && LOC.state === was && was !== "waiting") locTell(); }, 2500);
}
function ring(lat, lon, r) { const pts = []; for (let k = 0; k <= 48; k++) { const a = k / 48 * 2 * Math.PI; pts.push([lon + r * Math.sin(a) / (111320 * Math.cos(lat * Math.PI / 180)), lat + r * Math.cos(a) / 110540]); } return pts; }
function drawMe() {
  let ll = null, acc = null;
  if (PF.ready()) { const e = PF.est(); ll = xy2ll(e.x, e.y); acc = e.sd; } else if (S.gps) { ll = [S.gps.lat, S.gps.lon]; acc = S.gps.acc; }
  if (!ll) return;
  if (!meDot) { const el = document.createElement("div"); el.className = "me"; el.setAttribute("aria-hidden", "true"); meDot = new maplibregl.Marker({ element: el }).setLngLat([ll[1], ll[0]]).addTo(map); }
  else meDot.setLngLat([ll[1], ll[0]]);
  if (styleReady) map.getSource("acc").setData({ type: "Feature", geometry: { type: "Polygon", coordinates: [ring(ll[0], ll[1], Math.max(acc, 1))] } });
  if (!centred) { centred = true; map.jumpTo({ center: [ll[1], ll[0]], zoom: 18.5 }); }   // once, at the first position fix
}
// if you move the map yourself before your position is found, it is not pulled back to you
map.on("dragstart", () => { centred = true; }); map.on("zoomstart", e => { if (e.originalEvent) centred = true; });
setInterval(() => { if (!$("devScreen").classList.contains("on")) { drawMe(); refreshPins(false); ourBuildings(); } }, 2000);
// "My location": bring the map back to you. If you aren't found yet, it goes there as soon as you are.
$("btnLocate").onclick = () => { const me = myLL(); if (!me) { centred = false; askAgain("my location"); locTell(); return; }
  tellVO("The map now shows where you are."); centred = true; drawMe(); map.flyTo({ center: [me.lon, me.lat], zoom: Math.max(map.getZoom(), 17), duration: 800 }); };
// "Waychain": the device without guiding. NEXT, BACK and MAIN choose from the doors near you.
$("btnDevice").onclick = () => { startSensors(); askAgain("waychain"); const k = areaHere(); if (k) loadGuide(k).catch(() => toast("Could not load the map data. Check your connection and try again.")); DEV.state = "idle"; showDevice(); };
let selViaSR = false;
function guideLabel() { if (sel) $("cGuide").setAttribute("aria-label", `Guide to ${sel.properties.name}` + (pinMeta(sel) ? `, ${pinMeta(sel)}` : "") + ". Double-tap to start."); }
function openCard(f, viaSR) {
  sel = f; selViaSR = !!viaSR; $("cName").textContent = f.properties.name; $("cMeta").textContent = pinMeta(f) || locShort(); guideLabel();
  Object.values(pins).forEach(q => q.el.classList.toggle("sel", q.f === f));
  $("card").classList.add("open");
  // VoiceOver lands on the Guide button and reads the door's name and distance: the next double-tap starts guiding
  setTimeout(() => $("cGuide").focus(), viaSR ? 350 : 50);
}
function closeCard() { $("card").classList.remove("open"); sel = null; Object.values(pins).forEach(q => q.el.classList.remove("sel")); }
// closing the pop-up puts VoiceOver back on the door you had chosen
$("cClose").onclick = () => { const b = selViaSR && sel && [...$("srList").children].find(n => n.dataset.id === sel.properties.id); closeCard(); if (b) setTimeout(() => b.focus({ preventScroll: true }), 50); };
map.on("click", closeCard);
// VoiceOver: guiding starts after a moment, so the app doesn't talk over VoiceOver reading the page's title (or at the first press)
let pendingStart = null, swallowUntil = 0;
function beginNow() { if (!pendingStart) return; const f = pendingStart; pendingStart = null; clearTimeout(f.h); f.go(); }
["pointerdown", "pointerup", "touchstart", "touchend", "mousedown", "mouseup", "click", "keydown"].forEach(t =>
  $("devScreen").addEventListener(t, e => {
    if (pendingStart && e.target.closest && e.target.closest("#dMain, #dNext, #dBack")) { swallowUntil = Date.now() + 800; beginNow(); }
    if (Date.now() < swallowUntil && e.target.closest && e.target.closest("#dMain, #dNext, #dBack")) { e.stopImmediatePropagation(); e.preventDefault(); }
  }, true));
$("cGuide").onclick = () => {
  startSensors();                                         // must be first in the tap (iPhone permission pop-up)
  if (!sel) return; const f = sel, vo = selViaSR || prefs.speech === "voiceover";
  const area = Object.keys(AREAS).find(k => DOOR_AREA[f.properties.id] === k) || AREA;
  loadGuide(area).then(() => {
    const d = doorsList().find(x => x.id === f.properties.id); if (!d) { toast("No guidance data for this door"); return; }
    DEV.state = "guiding"; showDevice();
    if (!vo) { startGuide(d); return; }
    pendingStart = { go: () => startGuide(d) }; pendingStart.h = setTimeout(beginNow, 1500); voDraw();
  }).catch(() => toast("Could not load the map data. Check your connection and try again."));
};

// ---- settings and export
function sessStat() { const a = loadAll(); const n = a.sessions.reduce((s, x) => s + x.attempts.length, 0), m = a.sessions.reduce((s, x) => s + x.at_door.length, 0);
  $("sStat").textContent = `On this phone: ${a.sessions.length} sessions, ${n} guided walks, ${m} "at the door" confirmations. About ${Math.round(JSON.stringify(a).length / 1024)} KB.`; }
function speechLabel() { $("sSpeech").textContent = prefs.speech === "voiceover" ? "Spoken by: VoiceOver (tap to use the app's own voice)" : "Spoken by: the app's own voice (tap if you use VoiceOver)"; }
$("btnSettings").onclick = () => { persist(); sessStat(); speechLabel(); $("settings").classList.add("open"); setTimeout(() => $("sClose").focus(), 50); };
$("sClose").onclick = () => { $("settings").classList.remove("open"); $("btnSettings").focus(); };
// ---- button key on the device screen (seen and read by VoiceOver; the device behind it is hidden while open)
// Instructions page: opens over the map, focus goes to its heading, and back to the link on closing
function openInstr() { closeCard(); $("mapScreen").setAttribute("aria-hidden", "true"); $("mapScreen").inert = true; $("instr").classList.add("open"); $("instr").scrollTop = 0; setTimeout(() => $("instrTitle").focus({ preventScroll: true }), 50); }
function closeInstr() { $("instr").classList.remove("open"); $("mapScreen").removeAttribute("aria-hidden"); $("mapScreen").inert = false; setTimeout(() => $("btnInstr").focus({ preventScroll: true }), 50); }
$("btnInstr").onclick = e => { e.preventDefault(); openInstr(); }; $("instrTop").onclick = $("instrEnd").onclick = closeInstr;
document.addEventListener("keydown", e => { if (e.key === "Escape" && $("instr").classList.contains("open")) closeInstr(); });
function openKey() { $("dKey").classList.add("open"); $("devScreen").querySelector(".dev").inert = true; $("dKeyBtn").inert = true; setTimeout(() => $("dKeyTitle").focus(), 50); }
function closeKey() { $("dKey").classList.remove("open"); $("devScreen").querySelector(".dev").inert = false; $("dKeyBtn").inert = false; setTimeout(() => $("dKeyBtn").focus(), 50); }
$("dKeyBtn").onclick = openKey; $("dMapBtn").onclick = () => { if (G.active || DEV.state === "pick") return; clickSnd(); showMap(); }; $("dKeyClose").onclick = closeKey;
$("dKey").addEventListener("click", e => { if (e.target === $("dKey")) closeKey(); });
document.addEventListener("keydown", e => { if (e.key === "Escape" && $("dKey").classList.contains("open")) closeKey(); });
$("sSpeech").onclick = () => { prefs.speech = prefs.speech === "voiceover" ? "app" : "voiceover"; savePrefs(); speechLabel(); say("Speech will now come from " + (prefs.speech === "voiceover" ? "VoiceOver." : "the app's own voice.")); };
const exName = () => `waychain-PRIVATE-sessions-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`;
const exText = () => { persist(); return JSON.stringify(Object.assign({ exported_at: new Date().toISOString(), build: BUILD, private: "contains location data - do not publish" }, loadAll())); };
function download() { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([exText()], { type: "application/json" })); a.download = exName(); document.body.appendChild(a); a.click(); setTimeout(() => a.remove(), 1000); }
$("sExport").onclick = $("dExport").onclick = async () => {
  const file = new File([exText()], exName(), { type: "application/json" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: "Waychain sessions" }); } catch (e) {} } else download();
};
$("sClear").onclick = () => { if (!confirm("Delete all recorded sessions on this phone? Export them first. This cannot be undone.")) return;
  ALL = []; if (DB) DB.transaction("sessions", "readwrite").objectStore("sessions").clear(); SES = null; newSession(); sessStat(); };

// Export button on the device: shown once guiding has stopped and something was recorded
function exportBtnState() { const has = SES && ((SES.attempts || []).length || (SES.at_door || []).length);
  $("dExport").hidden = !(has && !G.active && DEV.state !== "pick"); }
setInterval(exportBtnState, 500);
// Guidance data follows where you are: the first GPS fix loads the other area's data if you are clearly there.
// Moving the map changes nothing (both areas' doors are always on it).
function areaDist(k, lat, lon) { return Math.hypot((lat - AREAS[k].lat) * 110540, (lon - AREAS[k].lon) * 111320 * Math.cos(lat * Math.PI / 180)); }
function areaHere() { if (!S.gps) return null; const d = k => areaDist(k, S.gps.lat, S.gps.lon), k = Object.keys(AREAS).sort((a, b) => d(a) - d(b))[0]; return d(k) < 15000 ? k : null; }
let areaChecked = false;
setInterval(() => { if (areaChecked || !S.gps || G.active || pendingStart) return; areaChecked = true;
  const k = areaHere(); if (k) loadGuide(k).catch(() => { areaChecked = false; }); }, 5000);

// ---- load data: the doors of every area
const DOOR_AREA = {};
Promise.all(Object.keys(AREAS).map(k => getJson(AREAS[k].doors).then(fc =>
  fc.features.filter(f => (f.properties.version || "v2") === "v2").map(f => { DOOR_AREA[f.properties.id] = k; return f; })).catch(() => [])))
  .then(lists => { features = [].concat(...lists); if (!features.length) toast("Could not load the door estimates"); drawPins(); });

window.Waychain = { PF, S, G: () => G, DEV, pitchFor, tickGap, get SPEAKING() { return SPEAKING; }, doorsList, nearest, startGuide, onStep, onGps, ll2xy, xy2ll, prefs, idbReady, loadAll, persist,
  strideNow, pullTo, atDoorConfirmed, _testStopLoop: () => { clearInterval(loop); loop = null; }, _testAudio: () => AC, map, get GD() { return GD; }, mainClick, mainDouble, mainHold, move, atDoorStart, P, pressDown, pressUp, CORNER_LOG };
})();
