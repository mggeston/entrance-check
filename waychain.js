/* Waysono - guidance prototype.
   Two screens: a map of door estimates, and the Waysono device (BACK, MAIN, NEXT).
   Tracking fuses GPS, step detection, compass/gyro and the map (a particle filter: hundreds of guesses of
   where you are, moved with every step, kept out of buildings, nudged by GPS, pulled onto corners).
   Everything recorded stays on this phone (IndexedDB) until you export it. Nothing is sent anywhere. */
"use strict";
(() => {
const BUILD = "device-52";
// Several areas. The map always shows the doors of all of them. Guidance data (buildings, streets) is loaded for one area at a time:
// chosen by ?area=ely in the link, else the last area used, else St Albans; the first GPS fix loads the other area's
// guidance data if you are clearly there, and pressing Guide on a door loads that door's area. The map never reloads.
const AREAS = { stalbans: { name: "St Albans", guide: "guide_data.json", doors: "entrances.geojson", lat: 51.7525, lon: -0.3386 },
                ely: { name: "Ely", guide: "guide_data_ely.json", doors: "entrances_ely.geojson", lat: 52.3985, lon: 0.2635 },
                berkhamsted: { name: "Berkhamsted", guide: "guide_data_berkhamsted.json", doors: "entrances_berkhamsted.geojson", lat: 51.7605, lon: -0.5650 },
                yaizu: { name: "Yaizu", guide: "guide_data_yaizu.json", doors: "entrances_yaizu.geojson", lat: 34.8705, lon: 138.3190 },
                stalbans_south: { name: "St Albans south", guide: "guide_data_stalbans_south.json", doors: "entrances_stalbans_south.geojson", lat: 51.7428, lon: -0.3410 },
                porthmadog: { name: "Porthmadog", guide: "guide_data_porthmadog.json", doors: "entrances_porthmadog.geojson", lat: 52.9272, lon: -4.1322 },
                oxford_centre: { name: "Oxford city centre", guide: "guide_data_oxford_centre.json", doors: "entrances_oxford_centre.geojson", lat: 51.752, lon: -1.2577 } };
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
  loadNet(ak);
  if (!PF.ready() && S.gps && Date.now() - S.gps.t < 120000) PF.gps(S.gps);   // standing still, the phone may not send a new location for a while
  }).finally(() => { if (guideLoading && guideLoading.p === p) guideLoading = null; });
  guideLoading = { ak, p }; return p;
}
loadGuide(AREA).catch(() => toast("Could not load the map data. Check your connection."));
const ll2xy = (lat, lon) => [(lon - O.lon) * O.kx, (lat - O.lat) * O.ky];
const xy2ll = (x, y) => [O.lat + y / O.ky, O.lon + x / O.kx];
function inPoly(x, y, r) { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [xi, yi] = r[i], [xj, yj] = r[j]; if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) c = !c; } return c; }
function inBuilding(x, y) { if (NET_POS && NW && cellAt(x, y) > 0) return false; const l = grid.get(Math.floor(x / CELL) + "," + Math.floor(y / CELL)); if (!l) return false; for (const i of l) if (inPoly(x, y, GD.buildings[i])) return true; return false; }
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
  S.unlockT = Date.now();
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
  S.heading = trustedHeading(S.headRaw, acc, t);
  if (t - (S.lastHeadRec || 0) > 200) { S.lastHeadRec = t; rec("hd", [t, Math.round(S.heading), acc == null ? null : Math.round(acc), Math.round(S.headRaw), S.tilt ? S.tilt[0] : null, S.tilt ? S.tilt[1] : null, S.alpha == null ? null : Math.round(S.alpha)]); }
}
// ---- an unreliable compass (device-51). The iPhone says how far out its compass may be. In 15 minutes of recorded walks it was typically 10 degrees from the
// walking direction when that was 10, and 57 when it was over 50 (metal or wiring nearby). The position follows the compass with every step, so it drifted
// 41 m from a good GPS signal. Now, while the compass is unreliable: the direction from just before, turned by what the gyroscope measures, and
// pulled towards the way GPS says you walk. The compass as it was is still recorded (headRaw).
const CM = { bad: false, doubt: false, h: 0, yaw: 0, okT: 0, log: [] }, CM_BAD = 30, CM_OK = 20, CM_OK_MS = 3000, CM_BACK_MS = 2000;
const mod360 = a => (a % 360 + 360) % 360, gyroLive = t => yawT && t - yawT < 1000;
function trustedHeading(raw, acc, t) {
  const poor = CM.doubt || acc != null && (acc < 0 || acc > (CM.bad ? CM_OK : CM_BAD));
  if (!CM.bad) {
    if (!poor) { const l = CM.log; if (!l.length || t - l[l.length - 1][0] > 200) { l.push([t, raw, yawSum]); while (l.length > 1 && t - l[1][0] >= CM_BACK_MS) l.shift(); } return raw; }
    const o = CM.log.length && t - CM.log[CM.log.length - 1][0] < 5000 ? CM.log[0] : [t, raw, yawSum];      // it goes wrong a little before it says so
    CM.bad = true; CM.okT = 0; CM.h = mod360(o[1] + (gyroLive(t) ? yawSum - o[2] : 0)); CM.yaw = yawSum; logEv("compass_unreliable", { acc: Math.round(acc), compass: Math.round(raw), using: Math.round(CM.h) });
  }
  if (poor) CM.okT = 0; else if (!CM.okT) CM.okT = t;
  CM.h = mod360(CM.h + yawSum - CM.yaw); CM.yaw = yawSum;
  if (CM.okT && t - CM.okT >= CM_OK_MS) { CM.bad = false; CM.log.length = 0; stepHeads.length = 0; stepLog.length = 0; logEv("compass_ok", { compass: Math.round(raw), was_using: Math.round(CM.h) }); return raw; }
  return CM.h;
}
function headingFromGps(g) {      // only while walking steadily and straight: then the way you walk is the way you face
  if (!CM.bad || g.hdg == null || !(g.hdg >= 0) || !(g.spd >= 0.6 && g.spd <= 2.5) || g.acc > 12 || stepTimes.filter(v => g.t - v < 2500).length < 3) return;
  const y = yawSince(g.t - 3000); if (y != null && Math.abs(y) > 30) return;
  CM.h = mod360(CM.h + (y == null ? 0.6 : 0.35) * norm180(g.hdg - CM.h));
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
  motionSeen();
  S.motionOK = true; yawIn(e, Date.now());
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
// ---------------------------------------------------------------- the start, before any motion data (device-36)
// Until the first motion reading arrives, steps can't be counted, so the position simply follows GPS and claims GPS's own error. Then tracking
// begins from the latest good GPS position. Later pauses and hidden pages change nothing here: they are only recorded for the export.
// Recorded: gps_only, motion_start, motion_stopped, motion_back, restart_from_gps, page_hidden, page_back.
const MO = { on: false, live: false, good: null, refix: false, hidT: 0 };      // on = motion has started; good = the latest GPS reading of 40 m or better
const drift = t => Math.min(100, 1.4 * Math.max(0, (Date.now() - t) / 1000 - 10));      // metres you may have walked since a reading that is over 10 s old
const gpsAge = () => MO.good ? Math.round((Date.now() - MO.good.t) / 1000) : null;
function motionCheck() { if (MO.live && !motionLive()) { MO.live = false; locLog("motion_stopped", { gps_age_s: gpsAge() }); } }
function motionSeen() {      // a motion reading has arrived
  motionCheck(); S.lastMotionT = Date.now(); if (MO.live) return; MO.live = true;
  if (MO.on) { locLog("motion_back", { gps_age_s: gpsAge() }); return; }
  const g = MO.good, had = PF.ready(); MO.on = true;
  if (had && g) { const [x, y] = ll2xy(g.lat, g.lon); MO.refix = Date.now() - g.t > 10000; PF.init(x, y, Math.max(g.acc, 10) + drift(g.t), "motion_start: from GPS"); PF.lastGpsUse = 0; }
  locLog("motion_start", { from: !had ? "the next GPS reading" : g ? "GPS" : "the door just confirmed", gps_acc_m: g ? Math.round(g.acc) : null, gps_age_s: gpsAge() });
}
setInterval(motionCheck, 500);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") { MO.hidT = Date.now(); locLog("page_hidden", G.active ? "guiding" : ""); }
  else if (MO.hidT) { locLog("page_back", { away_s: Math.round((Date.now() - MO.hidT) / 1000) }); MO.hidT = 0; } });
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
  if (MO.on && !motionLive()) {      // before the first motion data, the position follows GPS itself instead
    const len = spd * dt; rec("gmove", [g.t, +len.toFixed(2), Math.round(h)]);
    PF.step(h, len); stepHeads.push(h); if (stepHeads.length > 12) stepHeads.shift();
  }
}
// ---------------------------------------------------------------- particle filter
const N = 1000;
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
  const tx = best.k.x + (e.x - at.x), ty = best.k.y + (e.y - at.y), sd = 4;
  let tot = 0; const g = PF.P.map(p => { const v = p.w * Math.exp(-0.5 * ((p.x - tx) ** 2 + (p.y - ty) ** 2) / (sd * sd)); tot += v; return v; });
  if (tot > 1e-6) PF.P.forEach((p, i) => p.w = g[i] + 1e-12);
  else { const dx = tx - e.x, dy = ty - e.y; PF.P.forEach(p => { p.x += dx + gauss() * 0.8; p.y += dy + gauss() * 0.8; }); }   // estimate was too far off: move it
  PF.norm(); PF.resample && PF.resample();
  const e2 = PF.est(); PF.lastReset = { t: Date.now(), why: "corner" }; PF.stepsSinceReset = 0; PF.U = [0, 0]; PF.Dused = [0, 0];
  CORNER_LOG.push(Object.assign({ result: "fixed", corner_pt: [+best.k.x.toFixed(1), +best.k.y.toFixed(1)] }, info));
  logEv("corner_fix", Object.assign(info, { corner: [+best.k.vx.toFixed(2), +best.k.vy.toFixed(2)], moved_m: +Math.hypot(e2.x - e.x, e2.y - e.y).toFixed(2), how: tot > 1e-6 ? "reweight" : "shift" }));
  stepLog.length = 0;
}

// ---- how far to trust GPS (device-52). GPS used to count for the same small amount whether it was right or wrong. Now each reading gets a trust from 0 to 1:
// the accuracy it claims, and whether the distance it moved fits its own speed reading and the steps counted. Disagreements are logged as "doubt", never spoken.
const GH = [], TR = { v: 0, jumpT: 0, log: {} };      // GH = the last 6 seconds of GPS readings
function doubt(what, info) { const t = Date.now(); if (t - (TR.log[what] || 0) < 15000) return; TR.log[what] = t; logEv("doubt", Object.assign({ about: what }, info)); }
const clamp01 = v => Math.max(0, Math.min(1, v));
function gpsTrust(g) {
  const last = GH[GH.length - 1]; if (last && g.t <= last.t) return TR.v; GH.push(g); while (GH.length && g.t - GH[0].t > 6500) GH.shift();
  if (GH.length < 4 || !GD) return TR.v = 0;
  const P = GH.map(q => ll2xy(q.lat, q.lon)), n = P.length - 1, moved = Math.hypot(P[n][0] - P[0][0], P[n][1] - P[0][1]), hasV = GH.every(q => q.spd != null && q.spd >= 0);
  let bySpeed = 0; for (let i = 1; i <= n; i++) bySpeed += (hasV ? GH[i].spd : 0) * (GH[i].t - GH[i - 1].t) / 1000;
  const live = motionLive(), steps = stepTimes.filter(v => v > GH[0].t).length, bySteps = steps * strideNow(), hop = Math.hypot(P[n][0] - P[n - 1][0], P[n][1] - P[n - 1][1]), dt = (g.t - GH[n - 1].t) / 1000;
  if (hop > 6 + 2.2 * dt && !(g.spd > 2.5) && !(g.acc <= 8 && GH[n - 1].acc > 1.4 * g.acc)) {      // not when GPS is only settling: better accuracy than a moment ago
    TR.jumpT = g.t; doubt("gps_jumped", { m: +hop.toFixed(1), acc: Math.round(g.acc) }); }
  let v = clamp01((13 - g.acc) / 6);                                                // 7 m or better: full, 13 m or worse: none
  v *= hasV ? clamp01(1 - (moved - bySpeed - 3) / 5) : live ? 0.6 : 0.3;
  if (live) { const extra = moved - bySteps; v *= clamp01(1 - (extra - 4) / 5); if (extra > 8 && !(g.spd > 2.5)) doubt("gps_moved_without_steps", { m: +moved.toFixed(1), steps }); }
  if (g.t - TR.jumpT < 6000) v *= 0.2;
  return TR.v = v;
}
const gpsNow = () => { const g = GH[GH.length - 1]; return g && Date.now() - g.t < 4000 ? g : null; };
// metres each step really covers, by GPS speed. Small steps at a door cover little. Where GPS can't say: this person's own usual step.
let paceSaved = 0;
function stepLen() {
  const s = strideNow(), t = Date.now(), g = gpsNow(); if (!g || TR.v < 0.5 || t - g.t > 2500) return s;
  const w = GH.filter(q => t - q.t < 4500 && q.spd != null && q.spd >= 0), n = stepTimes.filter(v => t - v < 4500).length; if (w.length < 3 || n < 2) return s;
  const v = w.reduce((q, z) => q + z.spd, 0) / w.length * 1.1, L = v * 4.5 / n;      // GPS speed reads about 10% low against GPS distance on recorded walks
  if (n >= 6 && v > 0.7 && v < 2.2) {      // steady walking: learn this person's step and keep it for next time
    const k = prefs.step_gps || 1; prefs.step_gps = Math.max(0.65, Math.min(1.3, k + 0.03 * (L / (s / k) - k))); prefs.step_gps_n = (prefs.step_gps_n || 0) + 1;
    if (t - paceSaved > 20000) { paceSaved = t; savePrefs(); logEv("step_learned", { m: +strideNow().toFixed(2), scale: +prefs.step_gps.toFixed(2), steps: prefs.step_gps_n }); } }
  return Math.max(0.1, Math.min(s * 1.15, 0.25 * s + 0.75 * L));
}
// the way you walk (GPS) against the way the compass says. Steady disagreement: if the compass turned and the gyroscope did not, the compass is wrong, even with no
// warning from the phone. Otherwise the phone is held at an angle: the steps are turned to match, and the ticks still follow the phone.
const WK = { off: 0, D: [], ok: null, back: 0 };
const cmean = A => deg(Math.atan2(A.reduce((q, a) => q + Math.sin(rad(a)), 0), A.reduce((q, a) => q + Math.cos(rad(a)), 0)));
function walkCheck(g) {
  if (S.headRaw == null || S.headSrc !== "compass") return;
  if (CM.bad) { WK.D.length = 0; WK.off = 0; if (CM.doubt) { WK.back = Math.abs(norm180(S.headRaw - CM.h)) < 20 ? WK.back + 1 : 0; if (WK.back >= 5) { CM.doubt = false; WK.back = 0; } } return; }
  if (g.hdg == null || !(g.hdg >= 0) || !(g.spd >= 0.7 && g.spd <= 2.5) || TR.v < 0.6 || stepTimes.filter(v => g.t - v < 2500).length < 3) return;
  const y = yawSince(g.t - 3000); if (y != null && Math.abs(y) > 25) { WK.D.length = 0; return; }
  const d = norm180(g.hdg - S.headRaw); WK.D.push(d); if (WK.D.length > 8) WK.D.shift();
  if (WK.off && WK.D.length >= 3 && WK.D.slice(-3).every(v => Math.abs(norm180(v - WK.off)) > 30)) WK.off = 0;
  if (WK.D.length < 6) return; const m = cmean(WK.D), steady = WK.D.every(v => Math.abs(norm180(v - m)) < 22); if (!steady) return;
  if (Math.abs(m) < 20) { WK.off = 0; WK.ok = { raw: S.headRaw, yaw: yawSum, t: g.t }; return; }
  if (Math.abs(m) < 30) return;
  const o = WK.ok, slip = o && gyroLive(g.t) && g.t - o.t < 60000 ? norm180(S.headRaw - o.raw - (yawSum - o.yaw)) : null;
  if (slip != null && Math.abs(norm180(slip + m)) < 25) { CM.bad = CM.doubt = true; CM.okT = 0; CM.h = mod360(S.headRaw + m); CM.yaw = yawSum; WK.D.length = 0; WK.back = 0; WK.off = 0; doubt("compass", { off_by: Math.round(-m) }); return; }
  if (!WK.off) doubt("phone_at_an_angle", { deg: Math.round(-m) }); WK.off = m;
}
const PF = {
  P: null, stepsSinceReset: 0, lastReset: null, lastGpsUse: 0,
  raw: null,      // set while GPS is followed directly: the position itself, its claimed error and its time
  init(x, y, sd, why, biasSd = 0) {
    this.far = this.farGap = 0; this.raw = null; if (/^at_door/.test(why)) { MO.good = null; MO.refix = false; }      // a door you just confirmed is newer than any GPS reading so far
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
  follow(g) {
    const [x, y] = ll2xy(g.lat, g.lon), acc = Math.max(g.acc, 5), P = []; if (!this.P) locLog("gps_only", { why: "no motion data yet" });
    for (let i = 0; i < N; i++) P.push({ x: x + gauss() * acc / Math.SQRT2, y: y + gauss() * acc / Math.SQRT2, hb: 0, s: 1, bx: 0, by: 0, w: 1 / N });
    this.P = P; this.raw = { x, y, acc, t: g.t }; this.far = this.farGap = 0; stepLog.length = 0; this.stepsSinceReset = 0; this.U = [0, 0]; this.Dused = [0, 0];
    this.lastReset = { t: g.t, why: "following GPS: no motion data" }; rec("est", [Date.now(), +x.toFixed(2), +y.toFixed(2), +acc.toFixed(2)]);
  },
  gps(g) {
    const trust = gpsTrust(g);
    if (g.acc > 40) return;
    MO.good = g; if (!MO.on) { this.follow(g); return; }
    const [x, y] = ll2xy(g.lat, g.lon);
    if (this.P && MO.refix) { const e = this.est(); MO.refix = false; this.init(x, y, Math.max(g.acc, 10), "restart_from_gps");      // the GPS reading motion started from was old: begin again from a fresh one
      locLog("restart_from_gps", { moved_m: +Math.hypot(e.x - x, e.y - y).toFixed(1), gps_acc_m: Math.round(g.acc) }); return; }
    if (!this.P) { this.init(x, y, Math.max(g.acc, 10), "first_gps"); return; }
    if (g.t - this.lastGpsUse < 2500) return;  // GPS errors are correlated; don't let repeated fixes overwhelm the steps
    this.lastGpsUse = g.t;
    // each guess carries its own idea of the GPS offset (GPS on a high street is often 10 m out in the same direction for minutes)
    const sd = Math.max(g.acc, 5);
    this.farGap = 0; const m0 = this.est(), gap = Math.hypot(m0.x - x, m0.y - y), held = /^at_door/.test(this.lastReset && this.lastReset.why) && this.stepsSinceReset < 40;
    this.far = g.acc <= 20 && !held && gap > (trust > 0.6 ? Math.max(9, g.acc + m0.sd) : Math.max(15, 2 * g.acc + 2 * m0.sd)) ? (this.far || 0) + 1 : 0; this.farGap = this.far ? gap : 0;
    if (this.far) doubt("position", { gap_m: +gap.toFixed(1), gps_acc_m: Math.round(g.acc), gps_trust: +trust.toFixed(2) });
    if (this.far >= (trust > 0.6 ? 3 : 5)) {
      this.far = this.farGap = 0; const n = Math.round(this.P.length * 0.3), s0 = Math.max(g.acc, 10); this.norm();
      this.P.sort((a, b) => a.w - b.w); let keep = 0; this.P.forEach((p, i) => { if (i >= n) keep += p.w; });
      this.P.forEach((p, i) => { if (i >= n) { p.w *= 0.7 / keep; return; }
        let k = 0; do { p.x = x + gauss() * s0; p.y = y + gauss() * s0; k++; } while (inBuilding(p.x, p.y) && k < 20);
        p.hb = gauss() * 8; p.s = 1 + gauss() * 0.12; p.bx = p.by = 0; p.w = 0.3 / n; });
      stepLog.length = 0; this.stepsSinceReset = 0; this.U = [0, 0]; this.Dused = [0, 0]; this.lastReset = { t: Date.now(), why: "lost: some guesses restarted from GPS" }; logEv("reset_lost", { gap_m: +gap.toFixed(1), claimed_m: +m0.sd.toFixed(1), gps_acc_m: Math.round(g.acc) });
    }
    // GPS counts for more the more it can be trusted, and while the compass is unreliable
    const more = clamp01((trust - 0.3) / 0.7), jumped = g.t - TR.jumpT < 6000, pow = jumped ? 0.08 : Math.max(CM.bad ? 0.4 : 0.15, 0.15 + 0.35 * more), k = 1 - 0.2 * more;
    this.P.forEach(p => { p.bx *= k; p.by *= k; p.bx += gauss() * 0.4; p.by += gauss() * 0.4;
      const d2 = (p.x + p.bx - x) ** 2 + (p.y + p.by - y) ** 2; p.w *= Math.exp(-0.5 * d2 / (sd * sd)) ** pow + 1e-6; });
    this.norm();
  },
  step(h, len) {
    if (!this.P) return;
    this.stepsSinceReset += len == null ? 1 : len / strideNow();
    if (len == null) { const s0 = strideNow(), ux = Math.sin(rad(h)), uy = Math.cos(rad(h));
      this.U[0] += ux; this.U[1] += uy; this.Dused[0] += s0 * ux; this.Dused[1] += s0 * uy; }
    const LS = len == null ? stepLen() : 0;
    for (const p of this.P) {
      const hh = rad(h + p.hb + gauss() * 4), L = len == null ? LS * p.s * (1 + gauss() * 0.06) : len * (1 + gauss() * 0.08);
      p.x += L * Math.sin(hh); p.y += L * Math.cos(hh);
      if (inBuilding(p.x, p.y)) p.w *= 0.02; else if (NET_POS && NW && !cellAt(p.x, p.y)) p.w *= 0.4;   // off the walkable network: less likely (off since device-28)
    }
    // pavement rule: while guiding to a door and walking on its side of the street, stay within ~6 m of the shopfront
    if (G.active && G.door) {
      const d = G.door, o = d.info.out, f = d.info.fdir, m = this.est();
      const mOut = (m.x - d.x) * o[0] + (m.y - d.y) * o[1], mAl = (m.x - d.x) * f[0] + (m.y - d.y) * f[1];
      if (false && mOut < 12 && Math.abs(mAl) < 80) for (const p of this.P) {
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
    if (this.raw && !MO.on) return { x: this.raw.x, y: this.raw.y, sd: this.raw.acc + drift(this.raw.t), gps_bias: [0, 0] };
    let x = 0, y = 0; for (const p of this.P) { x += p.w * p.x; y += p.w * p.y; }
    let v = 0, bx = 0, by = 0; for (const p of this.P) { v += p.w * ((p.x - x) ** 2 + (p.y - y) ** 2); bx += p.w * (p.bx || 0); by += p.w * (p.by || 0); }
    return { x, y, sd: Math.max(Math.sqrt(v), (this.farGap || 0) / 2), gps_bias: [bx, by] };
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
function speechDone() { if (UTTS.length) return; if (SPEAKING) rec("speech", [Date.now(), "all_done"]); SPEAKING = false; speechEndT = Date.now(); setTimeout(wakeAudio, 250); }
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
// The user's own doors stay on this phone. Walks to them are kept in their own store, never in the sessions, so an export leaves them out
// unless the user ticks the box in Settings. Their names are also taken out of anything else that is recorded.
const OWN_NAMES = new Set(), OWN_LEFT = [], guidingOwn = () => !!(G.active && G.door && G.door.own); let OWN_WALKS = [], ownDB = null;
const ownDbReady = new Promise(res => { try { const rq = indexedDB.open("waychain-own", 1); rq.onupgradeneeded = () => rq.result.createObjectStore("walks", { keyPath: "id" });
  rq.onsuccess = () => { ownDB = rq.result; const g = ownDB.transaction("walks").objectStore("walks").getAll(); g.onsuccess = () => { const have = new Set(OWN_WALKS.map(w => w.id)); OWN_WALKS.push(...g.result.filter(w => !have.has(w.id))); res(true); }; g.onerror = () => res(false); };
  rq.onerror = () => res(false); } catch (e) { res(false); } });
const ownStore = f => ownDbReady.then(() => { if (ownDB) try { f(ownDB.transaction("walks", "readwrite").objectStore("walks")); } catch (e) { toast2("Could not save the recording of this walk"); } });
function ownWalkPut(w) { w.session = SES && SES.id; const i = OWN_WALKS.findIndex(x => x.id === w.id); if (i >= 0) OWN_WALKS[i] = w; else OWN_WALKS.push(w); ownStore(s => s.put(w)); }
function hideNames(v) { let t = JSON.stringify(v); const t0 = t; OWN_NAMES.forEach(n => { const q = JSON.stringify(n).slice(1, -1); if (t.includes(q)) t = t.replace(new RegExp("(^|[^\\p{L}\\p{N}])" + q.replace(/[\\^$.*+?()[\]{}|\/]/g, "\\$&") + "(?![\\p{L}\\p{N}])", "gu"), "$1your own door"); }); return t === t0 ? v : JSON.parse(t); }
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
  if (OWN_LEFT.length) ownTimes(SES, OWN_LEFT);      // near a door that was moved or deleted a moment ago
  if (guidingOwn() && G.att) { delete SES.live_attempt; ownWalkPut(Object.assign({}, G.att.meta, { log: G.att.log, at_door: G.att.at_door, in_progress: true, saved_at: new Date().toISOString() })); }
  else if (G.active && G.att) SES.live_attempt = Object.assign({}, G.att.meta, { log: G.att.log, at_door: G.att.at_door, in_progress: true, saved_at: new Date().toISOString() });
  else delete SES.live_attempt;
  const i = ALL.findIndex(s => s.id === SES.id);
  if (i >= 0) ALL[i] = SES; else ALL.push(SES);
  if (DB) idbPut(SES); else idbReady.then(() => idbPut(SES));
}
setInterval(persist, 10000);
window.addEventListener("pagehide", persist);
document.addEventListener("visibilitychange", () => { if (document.hidden) persist(); });   // iPhone: switching app / locking
function cur() { return G.active && G.att ? G.att.log : (SES ? SES.free : null); }
function rec(kind, v) { const L = cur(); if (!L || S.adding) return;      // nothing is recorded while one of the user's own doors is being added
  if (OWN_NAMES.size && v !== undefined && (kind === "said" || kind === "speech" || kind === "ev") && !guidingOwn()) v = hideNames(v);
  (L[kind] = L[kind] || []).push(v);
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
  if (door.own && !guidingOwn()) { ownWalkPut({ id: "p" + Date.now(), at_door: [s] }); return s; }
  if (!door.own) SES.at_door.push(s); if (G.active && G.att) G.att.at_door.push(s); persist();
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
  if (!PF.ready() || S.headRaw == null || CM.bad || stepHeads.length < 6) return;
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
  if (S.heading == null || !door.info || door.own) return null;      // nobody knows which way the wall of a user's own door faces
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
// ================================================================ walking routes (device-28, route test page only)
// The walkable network is a grid of 1 m squares made from OpenStreetMap (scripts/77_walk_network.py): 0 can't walk, 1 mapped pavement or
// footpath, 2 small road, 3 main road, 4 crossing, 5 car park or service lane (vehicles), 6 road edge or shop front with no mapped pavement.
// To the user nothing changes: "Guiding to X, N metres", ticks, distances, arrival. Inside, the ticks point at a spot a few metres ahead
// on the route (a silent waypoint), never back to one already passed. The route chooses where the tone points; it is never used to
// move the position. The only new speech: before a road the ticks stop and it says what is there.
const TURN_SPEECH = true;       // turns are announced early, once each, by speech only (user, 22 Dec 2026)
const TURN_AHEAD = 10;          // metres before the turn
const NET_POS = false;          // true = the walking map also counts as evidence of where you are (device-24 did this; it adds overconfidence)
const LOOK = 6;                 // metres ahead on the route that the ticks point at
let NW = null;
function loadNet(ak) {
  NW = null;
  return getJson(`walk_${ak}.json`).then(j => {
    if (GUIDE_AREA !== ak) return;
    const b = atob(j.runs), c = new Uint8Array(j.w * j.h); let k = 0;
    for (let i = 0; i < b.length; i += 2) { const v = b.charCodeAt(i) | b.charCodeAt(i + 1) << 8, n = v & 8191; c.fill(v >> 13, k, k + n); k += n; }
    NW = { ak, x0: j.x0, y0: j.y0, w: j.w, h: j.h, c, crossings: j.crossings, places: j.places, doorAt: j.door_at };
  }).catch(() => logEv("route", "no walking map for this area"));
}
const cellAt = (x, y) => { const i = Math.floor(x - NW.x0), j = Math.floor(y - NW.y0); return i < 0 || j < 0 || i >= NW.w || j >= NW.h ? 0 : NW.c[j * NW.w + i]; };
const FOOTISH = v => v === 1 || v === 6, VEHICLE = v => v >= 2 && v <= 5;
function along2(x0, y0, x1, y1, f) { const L = Math.hypot(x1 - x0, y1 - y0), n = Math.max(1, Math.ceil(L / 0.45)); for (let i = 0; i <= n; i++) if (f(cellAt(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n)) === false) return false; return true; }
// a straight line you can walk: pavement all the way, with a little room (0.7 m) on both sides
const pavementLine = (p, q) => { const L = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1, nx = -(q[1] - p[1]) / L * 0.7, ny = (q[0] - p[0]) / L * 0.7; return [0, 1, -1].every(k => along2(p[0] + k * nx, p[1] + k * ny, q[0] + k * nx, q[1] + k * ny, v => k ? v > 0 : FOOTISH(v))); };
const roadBetween = (p, q, lanes = false) => { let n = 0; along2(p[0], p[1], q[0], q[1], v => { if (v === 2 || v === 3 || v === 4 || lanes && v === 5) n++; }); return n >= 4; };   // about 2 m of road (or lane) or more
function snapWalk(x, y, R = 40) {   // nearest square you can stand on (to start a route from; never used to move the position)
  let b = null, bd = R; const cx = Math.floor(x), cy = Math.floor(y);
  for (let r = 0; r <= Math.min(R, bd + 1); r++) for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) { if (Math.max(Math.abs(i), Math.abs(j)) !== r) continue;
    const v = cellAt(cx + i + 0.5, cy + j + 0.5); if (!FOOTISH(v) && v !== 5) continue; const d = Math.hypot(cx + i + 0.5 - x, cy + j + 0.5 - y) + (v === 5 ? 3 : 0); if (d < bd) { bd = d; b = [cx + i + 0.5, cy + j + 0.5]; } }
  return b;
}
const XCOST = { controlled: 1.5, zebra: 2, marked: 5, uncontrolled: 5, unknown: 5, unmarked: 7, path: 5 };
function crossingNear(x, y, R = 14) { let b = null, bd = R; for (const c of NW.crossings) { const d = Math.hypot(c.x - x, c.y - y); if (d < bd) { bd = d; b = c; } } return b; }
function gridPath(a, b, M) {
  const X0 = Math.max(NW.x0, Math.floor(Math.min(a[0], b[0]) - M)), Y0 = Math.max(NW.y0, Math.floor(Math.min(a[1], b[1]) - M));
  const W = Math.min(NW.x0 + NW.w, Math.ceil(Math.max(a[0], b[0]) + M)) - X0, H = Math.min(NW.y0 + NW.h, Math.ceil(Math.max(a[1], b[1]) + M)) - Y0; if (W < 2 || H < 2) return null;
  const C = NW.c, ox = X0 - NW.x0, oy = Y0 - NW.y0, at = (i, j) => i < 0 || j < 0 || i >= W || j >= H ? 0 : C[(j + oy) * NW.w + i + ox];
  const g = new Float32Array(W * H).fill(Infinity), from = new Int32Array(W * H).fill(-1), done = new Uint8Array(W * H), xc = new Map();
  const S0 = Math.floor(a[1] - Y0) * W + Math.floor(a[0] - X0), E = Math.floor(b[1] - Y0) * W + Math.floor(b[0] - X0), ex = E % W, ey = (E - ex) / W;
  const hk = [], hv = []; const push = (k, v) => { let i = hk.length; hk.push(k); hv.push(v); while (i) { const p = (i - 1) >> 1; if (hk[p] <= k) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p; } hk[i] = k; hv[i] = v; };
  const pop = () => { const v = hv[0], k = hk.pop(), u = hv.pop(), n = hk.length; if (n) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && hk[c + 1] < hk[c]) c++; if (hk[c] >= k) break; hk[i] = hk[c]; hv[i] = hv[c]; i = c; } hk[i] = k; hv[i] = u; } return v; };
  g[S0] = 0; push(0, S0);
  // cost per metre: mapped pavement or footpath 1 (a little more at its very edge), road edge or shop front with no mapped pavement 1.6,
  // car park or service lane 6, small road 10, main road 35, crossing by type
  while (hk.length) {
    const u = pop(); if (done[u]) continue; done[u] = 1; if (u === E) break; const x = u % W, y = (u - x) / W;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) { if (!i && !j) continue; const v = at(x + i, y + j); if (!v || (i && j && (!at(x + i, y) || !at(x, y + j)))) continue; const n = (y + j) * W + x + i; if (done[n]) continue;
      let c = 1; if (v === 1) { if (!at(x + i + 1, y + j) || !at(x + i - 1, y + j) || !at(x + i, y + j + 1) || !at(x + i, y + j - 1)) c = 1.4; } else if (v === 6) c = 1.6; else if (v === 5) c = 6; else if (v === 2) c = 10; else if (v === 3) c = 35;
      else { c = xc.get(n); if (!c) { const q = crossingNear(X0 + x + i + 0.5, Y0 + y + j + 0.5); c = q ? XCOST[q.kind] || 5 : 6; xc.set(n, c); } }
      const k = g[u] + c * (i && j ? 1.4142 : 1); if (k < g[n]) { g[n] = k; from[n] = u; push(k + Math.hypot(x + i - ex, y + j - ey), n); } } }
  if (!done[E]) return null;
  const P = []; for (let u = E; u >= 0; u = from[u]) { const x = u % W; P.push([X0 + x + 0.5, Y0 + (u - x) / W + 0.5, at(x, (u - x) / W)]); } return P.reverse();
}
const openLine = (p, q) => along2(p[0], p[1], q[0], q[1], v => v > 0);
function pull(P, clear = pavementLine) {      // straighten a run of pavement squares: keep only the points where something is in the way
  const out = [P[0]]; let i = 0; while (i < P.length - 1) { let j = P.length - 1; while (j > i + 1 && !clear(P[i], P[j])) j -= j - i > 40 ? 4 : 1; j = Math.max(j, i + 1); out.push(P[j]); i = j; } return out;
}
const spoken = m => { const n = Math.max(1, Math.round(m)); return `${n} metre${n === 1 ? "" : "s"}`; };
function wallsBeside(x, y, h) { const s = Math.sin(rad(h + 90)), c = Math.cos(rad(h + 90)); let n = 0; for (const k of [-1, 1]) for (let d = 1; d <= 4; d += 0.5) if (inBuilding(x + k * d * s, y + k * d * c)) { n++; break; } return n === 2; }
function placeName(R, s, end) {   // what the leg after a turn is called (used only if turn announcements are switched on)
  const h = bearing(...R.at(s + 1), ...R.at(Math.min(end, s + 12))), votes = {}; let square = 0, alley = 0, covered = 0, n = 0;
  for (let q = s + 3; q <= Math.min(end, s + 18); q += 3) { const [x, y] = R.at(q); n++;
    if (NW.places.some(p => p.k === "square" && inPoly(x, y, p.pts))) square++; if (wallsBeside(x, y, h)) alley++;
    if (NW.places.some(p => p.k === "covered" && p.pts.some((v, i) => i && ptSeg(x, y, p.pts[i - 1], v) < 2.5))) covered++;
    let best = null, bd = 10; GD.streets.forEach(w => { if (!properName(w)) return; for (let i = 1; i < w.pts.length; i++) { const d = ptSeg(x, y, w.pts[i - 1], w.pts[i]); if (d >= bd) continue; const a = Math.abs(norm180(bearing(...w.pts[i - 1], ...w.pts[i]) - h)); if (a < 35 || a > 145) { bd = d; best = w.name; } } });
    if (best) votes[best] = (votes[best] || 0) + 1; }
  const top = Object.entries(votes).sort((a, b) => b[1] - a[1])[0];
  if (top && top[1] * 2 >= n) return "onto " + top[0]; if (square * 2 > n) return "into the square"; if (covered * 2 > n || alley * 2 > n) return "into the alley"; return "onto the footpath";
}
function ptSeg(x, y, a, b) { const vx = b[0] - a[0], vy = b[1] - a[1], t = Math.max(0, Math.min(1, ((x - a[0]) * vx + (y - a[1]) * vy) / (vx * vx + vy * vy || 1))); return Math.hypot(a[0] + t * vx - x, a[1] + t * vy - y); }
const KINDS = { controlled: "controlled crossing", zebra: "zebra crossing", uncontrolled: "uncontrolled crossing", unmarked: "unmarked crossing", marked: "marked crossing", unknown: "crossing", path: "crossing" };   // only what OpenStreetMap records
// Turns on the route: the way over the 6 m before a spot against the way over the 6 m after it, 50 degrees or more (less is a bend you just follow). Turns that belong to
// crossing a road are left out: the road message covers that spot.
function findTurns(R, X) {
  const ch = [], T = []; for (let s = 3; s < R.len - 4; s += 0.5) { const p = R.at(s), u = R.at(s - 6), v = R.at(s + 6); ch.push([s, norm180(bearing(...p, ...v) - bearing(...u, ...p))]); }
  for (const c of [...ch].sort((p, q) => Math.abs(q[1]) - Math.abs(p[1]))) { if (Math.abs(c[1]) < 50) break; if (T.every(q => Math.abs(q[0] - c[0]) > 7)) T.push(c); }
  return T.sort((p, q) => p[0] - q[0]).map(c => ({ s: c[0], side: c[1] < 0 ? "left" : "right", deg: Math.round(c[1]), at: R.at(c[0]), road: X.some(z => c[0] >= z.s0 - 6 && c[0] <= z.s1 + 6) }));
}
// Which road is this stretch of road surface? The nearest named street is often the one you walk ALONG, past the mouth of a side road: it was then
// named, and the ticks pointed over it, when only the side road had to be crossed (device-49). Since device-50 the answer is the road whose own line the
// route cuts over. GD.roads has every road for vehicles, named or not; GD.streets only those near a mapped door (used if a town has no GD.roads).
//   p, q = the route just before and just after the road; m = the middle of it; cells = the map squares walked over; c = a mapped crossing, if any
// Gives null if no road is crossed at all, else { road: its name or null, side: true if it is a side road off the street you walk along,
//   brg: which way the road runs, or null, c: the crossing, or null if it belongs to another road }
const BIG_ROAD = /^(motorway|trunk|primary|secondary|tertiary)/, ALONG_DEG = 40, SIDE_JUNCTION_M = 15, BESIDE_M = 20;
const roadsAll = () => GD.roads || GD.streets.filter(w => properName(w) && DRIVEN.test(w.kind || ""));
const angleOff = (a, b) => { const t = Math.abs(norm180(a - b)); return Math.min(t, 180 - t); };      // between two lines, 0 to 90
const leftOf = (a, u, v) => (u[0] - a[0]) * (v[1] - a[1]) - (u[1] - a[1]) * (v[0] - a[0]);
const meet = (a, u, v, w) => leftOf(a, u, v) * leftOf(a, u, w) <= 0 && leftOf(v, w, a) * leftOf(v, w, u) <= 0;
function roadCrossed(p, q, m, cells, c) {
  const way = bearing(...p, ...q), ends = [[p, -3], [q, 3]].map(([o, k]) => [o[0] + k * Math.sin(rad(way)), o[1] + k * Math.cos(rad(way))]), line = [ends[0], p, q, ends[1]];
  let hit = null, along = null, cutAlong = false;      // hit = the road cut over most squarely and nearest the middle, or the one a mapped crossing here is over; along = the nearest road running the way you walk
  for (const w of roadsAll()) for (let i = 1; i < w.pts.length; i++) { const a = w.pts[i - 1], b = w.pts[i];
    if (Math.max(a[0], b[0]) < m[0] - 40 || Math.min(a[0], b[0]) > m[0] + 40 || Math.max(a[1], b[1]) < m[1] - 40 || Math.min(a[1], b[1]) > m[1] + 40) continue;
    const over = !!(c && c.road && c.road === w.name), g = bearing(...a, ...b), off = angleOff(g, way), fit = off - 4 * ptSeg(m[0], m[1], a, b) + (over ? 60 : 0), cut = over && ptSeg(m[0], m[1], a, b) < 4 || line.some((u, k) => k && meet(line[k - 1], u, a, b)), d = ptSeg(m[0], m[1], a, b);
    if (cut && (off >= ALONG_DEG || over) && (!hit || fit > hit.fit)) hit = { name: w.name || null, brg: g, fit, big: BIG_ROAD.test(w.kind || "") };
    if (off < ALONG_DEG && d < BESIDE_M && (!along || d < along.d)) along = { name: w.name || null, d, brg: g, a, b }; if (cut && off < ALONG_DEG) cutAlong = true; }
  if (hit) {      // the crossing counts only if it is over this road: another street's crossing can be a few metres away
    const own = c && (!c.road || c.road === hit.name || c.road !== (along && along.name) && ptSeg(c.x, c.y, p, q) < 3) ? c : null;
    return { road: hit.name || own && own.road || null, side: !!along && !hit.big && !cutAlong, brg: hit.brg, c: own };
  }
  // no road line is cut over
  if (along && !cutAlong && cells.every(v => v[2] === 4) && c && c.road === along.name) {      // only the edge of a crossing over the street you walk along, unless a road leaves it here
    const k = [90, -90].map(t => rad(along.brg + t)).sort((x, y) => ptSeg(m[0] + 5 * Math.sin(y), m[1] + 5 * Math.cos(y), along.a, along.b) - ptSeg(m[0] + 5 * Math.sin(x), m[1] + 5 * Math.cos(x), along.a, along.b))[0];
    if (![3, 5, 7, 9].some(t => isRoad(m[0] + t * Math.sin(k), m[1] + t * Math.cos(k)))) return null;
    return { road: null, side: true, brg: null, c: null };
  }
  const near = streetNear(m[0], m[1], 12, true), name = c && c.road || near && near.name || null;
  if (!along || cutAlong || cells.filter(v => v[2] === 3).length * 2 > cells.length || c && c.road === along.name) return { road: name, side: false, brg: null, c };
  // a side road the map has no line for: its name from the lists of junctions, only if one name is possible
  const J = [...(GD.corners || []), ...(GD.junctions || [])].filter(v => v.names.includes(along.name)).map(v => ({ n: v.names, d: Math.hypot(v.x - m[0], v.y - m[1]) })).sort((x, y) => x.d - y.d), j = J[0];
  const drawn = n => roadsAll().some(w => w.name === n && w.pts.some((v, i) => i && ptSeg(m[0], m[1], w.pts[i - 1], v) < SIDE_JUNCTION_M));
  const other = j && j.d <= SIDE_JUNCTION_M ? [...new Set(J.filter(v => v.d < j.d + 4).flatMap(v => v.n))].filter(n => n !== along.name && !/^unnamed /.test(n) && !drawn(n)) : [];
  return { road: c && c.road || (other.length === 1 ? other[0] : null), side: true, brg: null, c };
}
function planRoute(d, x, y) {
  if (!NW || NW.ak !== GUIDE_AREA) return null;
  const a = snapWalk(x, y), t = NW.doorAt[d.wayId || d.id], b = t && cellAt(t[0], t[1]) ? t : snapWalk(d.x + d.info.out[0] * 1.5, d.y + d.info.out[1] * 1.5, 12); if (!a || !b) return null;
  let P = null; for (const M of [80, 250, 500]) { P = gridPath(a, b, M); if (P && (M === 500 || !P.some(p => p[2] === 3))) break; } if (!P) return null;    // look further if it had to use a main road
  // pieces: walkway, road or lane, walkway, ... (a refuge island in the middle belongs to the road)
  const runs = []; P.forEach(p => { const r = VEHICLE(p[2]); if (!runs.length || runs[runs.length - 1].r !== r) runs.push({ r, p: [] }); runs[runs.length - 1].p.push(p); });
  for (let i = 1; i < runs.length - 1;) { const q = runs[i]; if ((q.r && q.p.length < 2) || (!q.r && q.p.length < 6)) { runs[i - 1].p.push(...q.p, ...runs[i + 1].p); runs.splice(i, 2); } else i++; }
  const V = []; const roads = [];
  runs.forEach(q => { if (q.r) { const i0 = Math.max(0, V.length - 1); V.push(...pull(q.p, openLine)); roads.push({ i: i0, j: V.length, cells: q.p }); } else V.push(...pull(q.p)); });
  const cum = [0]; for (let i = 1; i < V.length; i++) cum.push(cum[i - 1] + Math.hypot(V[i][0] - V[i - 1][0], V[i][1] - V[i - 1][1])); const len = cum[cum.length - 1];
  const R = { V, cum, len, s: 0, sp: 0, off: 0, at(s) { s = Math.max(0, Math.min(len, s)); let i = 1; while (i < V.length - 1 && cum[i] < s) i++; if (V.length < 2) return [V[0][0], V[0][1]]; const k = (s - cum[i - 1]) / (cum[i] - cum[i - 1] || 1); return [V[i - 1][0] + k * (V[i][0] - V[i - 1][0]), V[i - 1][1] + k * (V[i][1] - V[i - 1][1])]; } };
  // each stretch of real road: a crossing over it. Service roads and car park lanes are walked over with nothing said and no silence
  // (user, 22 Dec 2026), and where a lane runs into a road, the stretch starts at the road itself.
  const X = roads.flatMap(q => { const e0 = Math.max(0, cum[Math.max(0, q.i)]), e1 = cum[Math.min(cum.length - 1, q.j)], C = q.cells, g = [];
    C.forEach((c, k) => { if (c[2] === 5) return; const l = g[g.length - 1]; if (l && k - l[1] <= 6) l[1] = k; else g.push([k, k]); });
    const sAt = p => { let b = e0, bd = 1e9; for (let s = e0; s <= e1; s += 0.5) { const v = R.at(s), d = Math.hypot(v[0] - p[0], v[1] - p[1]); if (d < bd) { bd = d; b = s; } } return b; };
    return g.filter(([a, b]) => b > a).flatMap(([a, b]) => { const cells = C.slice(a, b + 1), m = cells[cells.length >> 1], c = cells.some(v => v[2] === 4) ? crossingNear(m[0], m[1]) : null;
      const road = cells.some(v => v[2] === 2 || v[2] === 3);
      if (!road && !(c && c.road && /Road|Street|Hill|Way|Lane|Avenue|Close/.test(c.road) && streetNear(m[0], m[1], 8, true))) return [];     // a crossing over a lane only
      const s0 = a ? sAt(C[a]) : e0, s1 = b < C.length - 1 ? sAt(C[b]) : e1;
      const o = roadCrossed(R.at(s0 - 0.5), R.at(s1 + 0.5), m, cells, c); return o ? [Object.assign({ s0, s1 }, o)] : []; }); });
  const L = [];
  R.turns = TURN_SPEECH ? findTurns(R, X) : [];      // kept apart from the stages: they never change where the tone points
  X.forEach(z => L.push({ kind: "cross", s: z.s0, s0: z.s0, s1: z.s1, crossing: z.c, road: z.road, side: z.side, brg: z.brg }));
  L.sort((p, q) => p.s - q.s); L.push({ kind: "door", s: len });
  R.stages = L; R.i = 0; return R;
}
const stageGoal = q => q.kind === "door" ? G.door.name : q.kind === "turn" ? `${q.side} turn ${q.onto}` : q.crossing ? `${q.road ? q.road + " " : ""}${KINDS[q.crossing.kind] || "crossing"}` : `the kerb${q.road ? " on " + q.road : ""}`;
// a place inside a shopping centre or another big building: guide to the way in that is the shortest walk from here (Maggie, 29 Dec 2026). Chosen once, at the start, and kept
const WAYS_TRIED = 4;           // the walk is worked out for the four nearest in a straight line
function nearestWay(d, e) {
  const L = (d.info.ways || []).map(id => ({ id, w: GD.doors[id] })).filter(q => q.w).sort((p, q) => Math.hypot(p.w.x - e.x, p.w.y - e.y) - Math.hypot(q.w.x - e.x, q.w.y - e.y)); if (!L.length) return d;
  const go = q => { const [lat, lon] = xy2ll(q.w.x, q.w.y); return Object.assign({}, d, { wayId: q.id, x: q.w.x, y: q.w.y, lat, lon, info: Object.assign({}, q.w, { inside: d.info.inside, inside_short: d.info.inside_short, ways: d.info.ways }) }); };
  let b = null, bd = Infinity; if (L.length > 1) for (const q of L.slice(0, WAYS_TRIED)) { const g = go(q), R = planRoute(g, e.x, e.y); if (R && R.len < bd) { bd = R.len; b = g; } }
  return b || go(L[0]);
}
const inIt = d => d.info && d.info.inside, inWays = d => inIt(d) && d.info.ways ? d.info.ways.length : 0, guidingTo = d => inWays(d) ? `This door is in ${inIt(d)}. Guiding to ${inWays(d) > 1 ? `the nearest entrance to ${d.info.inside_short || inIt(d)}` : "its main entrance"}` : inIt(d) ? `${d.name} is in ${inIt(d)}. Guiding to the door of ${inIt(d)}` : `Guiding to ${d.name}`, arrivedAt = d => inWays(d) ? `You've arrived at ${inWays(d) > 1 ? "an entrance to" : "the main entrance of"} ${d.info.inside_short || inIt(d)}. ${d.name} is inside.` : inIt(d) ? `You've arrived at the door of ${inIt(d)}. ${d.name} is inside.` : `You've arrived at ${d.name}.`;      // a shop inside another building
const doorNote = d => d.info && d.info.note ? " " + d.info.note : "";      // something to know about this door, e.g. "The door is up the stairs."
function announceRoute(first) {     // only at the start: door, distance, and the road if it is (or may be) across one
  const R = G.R; logEv("stage_announced", { stage: R.i, kind: R.stages[R.i].kind, metres: +(R.len - R.s).toFixed(1) });
  if (first) { const w = startRoad(); say(`${guidingTo(G.door)}, ${spoken(R.len - R.s)}.${doorNote(G.door)}${w}`, true); if (w) G.roadTalk = Date.now() + 6000 + (w.length + 40) * 70; } G.told = true;
}
// ---- turning: the gyroscope says how far you have turned (right is +); the compass stands in if there is no gyroscope
const YAW = []; let yawSum = 0, yawT = 0, yawLog = 0;
function yawIn(e, t) { const r = e.rotationRate, a = e.accelerationIncludingGravity; if (!r || r.alpha == null || !a) return; const m = Math.hypot(a.x, a.y, a.z) || 1, ios = /iPhone|iPad|Macintosh/.test(navigator.userAgent);      // the iPhone gives alpha, beta, gamma about x, y, z; others about z, x, y (checked against the compass on recorded turns: 3 degrees out, 44 the other way)
  const up = (ios ? -(r.alpha * a.x + r.beta * a.y + r.gamma * a.z) : r.beta * a.x + r.gamma * a.y + r.alpha * a.z) / m; if (yawT && t - yawT < 250) yawSum -= up * (t - yawT) / 1000; yawT = t; if (!YAW.length || t - YAW[YAW.length - 1][0] > 90) { YAW.push([t, yawSum]); if (YAW.length > 300) YAW.shift(); }
  const o = yawSince(t - 2500); if (o != null && Math.abs(o) > 50 && t - yawLog > 3000) { yawLog = t; logEv("turn_detected", { deg: Math.round(o), by: "gyroscope" }); } }
function yawSince(t) { if (!YAW.length || Date.now() - YAW[YAW.length - 1][0] > 1000) return null; const o = YAW.find(v => v[0] >= t) || YAW[0]; return yawSum - o[1]; }
const HH = []; setInterval(() => { if (S.heading != null) { HH.push([Date.now(), S.heading]); if (HH.length > 150) HH.shift(); } }, 200);
function hasTurned(w) { const y = yawSince(w.t - 2500), need = Math.max(40, Math.abs(w.deg) * 0.55), k = w.side === "left" ? -1 : 1; if (y != null) return y * k >= need;
  const o = HH.find(v => v[0] >= w.t - 2500); return !!o && S.heading != null && norm180(S.heading - o[1]) * k >= need; }
const walkSpeed = () => { const c = cadence(); return c ? c * strideNow() : 1.1; };
// said once per turn, also when the route is planned again: a turn the same way within 12 m of one already said is the same turn
function turnCue(R, err) {
  if (SPEAKING || G.over || Date.now() < G.roadTalk || R.off >= Math.max(6, 2 * err)) return;
  const q = R.turns.find(q => !q.done && !q.road && q.s > R.sp - 1); if (!q || q.s - R.sp > TURN_AHEAD) return;
  // left and right only make sense when you face along the route: wait until you do
  if (S.heading != null && Math.abs(norm180(bearing(...R.at(Math.max(0, R.sp - 2)), ...R.at(Math.min(q.s, R.sp + 4))) - S.heading)) > 60) return; q.done = true;
  const old = (G.turnsSaid = G.turnsSaid || []).some(o => o.side === q.side && Math.hypot(o.at[0] - q.at[0], o.at[1] - q.at[1]) < 12), m = q.s - R.sp;
  logEv(old ? "turn_said_before" : "turn_said", { side: q.side, deg: q.deg, ahead_m: +m.toFixed(1), at: q.at.map(v => +v.toFixed(1)), err_m: +err.toFixed(1), unsure: !!G.unsure }); if (old) return;
  G.turnsSaid.push(q); const w = q.side === "left" ? "Left" : "Right"; say(m < 3 ? `${w} turn now.` : `${w} turn in ${spoken(m)}.`, false);
}
function nextStage() { const R = G.R; if (R.i < R.stages.length - 1) R.i++; logEv("stage", { stage: R.i, kind: R.stages[R.i].kind }); }
// Which side of a road the position guesses are on, compared with the route: null = can't tell yet
function otherSide(e, p) { let o = 0, w = 0, ox = 0, oy = 0; const n = PF.P.length; for (let k = 0; k < n; k += 5) { const q = PF.P[k]; w += q.w; if (roadBetween([q.x, q.y], p)) { o += q.w; ox += q.w * q.x; oy += q.w * q.y; } } return { f: w ? o / w : 0, x: o ? ox / o : e.x, y: o ? oy / o : e.y }; }
function replan(e, why, x = e.x, y = e.y) {      // a new route from where you are now; nothing is said
  const now = Date.now(); if (G.replanT && now - G.replanT < 6000) return; G.replanT = now; const R = planRoute(G.door, x, y); logEv("route", { why, found: !!R, metres: R && Math.round(R.len), stages: R && R.stages.map(stageGoalFor) }); if (!R) return;
  G.R = R; G.turn = null;      // what was already said stays said
}
// ---- is that road really being crossed? The position can drift over a road; only steps taken across it count as crossing
const STEPS = [], CROSS_ERR = 12, HOLD_STEPS = 25;
const roadWay = (x, y) => { const g = streetNear(x, y, 30, true); return g ? g.brg : null; };
function walkedOver(x, y, ox, oy) {      // metres walked towards the far side (within 45 degrees of straight across) in the last 25 s: enough to have crossed?
  const b = roadWay(x, y); if (b == null) return true; const n = [90, -90].map(k => b + k).sort((p, q) => Math.abs(norm180(p - bearing(x, y, ox, oy))) - Math.abs(norm180(q - bearing(x, y, ox, oy))))[0], now = Date.now();
  let m = 0; for (const s of STEPS) if (now - s[0] < 25000 && Math.abs(norm180(s[1] - n)) < 45) m += s[2]; return m >= 4;
}
function alongNotOver(w) {      // the last 8 steps, after the kerb should have been reached, all went along the road instead of over it
  const a = STEPS.slice(-8), R = G.R; if (a.length < 8 || a[0][3] <= w.steps + (w.approach + 3) / strideNow()) return false;
  const b = bearing(...R.at(w.s0), ...R.at(w.s1)); return a.every(s => { const d = Math.abs(norm180(s[1] - b)); return d > 55 && d < 125; });
}
const inDoubt = () => G.doubt != null && S.steps - G.doubt < HOLD_STEPS;
const stageGoalFor = q => q.kind === "door" ? "door" : stageGoal(q);
const posErr = e => Math.max(1.5 * e.sd, 4);   // replay of the 8 walks (21 Dec): the real error was a median 2.9 times the app's own spread, so allow three times it, and never under 4 m
// ================================================================ roads: what is said, and where the ticks point (26 December 2026)
// Three rules. The ticks never stop for a road. Every road message names the road. Nothing here waits for the app to decide you have crossed.
const ROAD_M = 12, isRoad = (x, y) => { const v = cellAt(x, y); return v === 2 || v === 3 || v === 4; };
const DRIVEN = /^(primary|secondary|tertiary|trunk|residential|unclassified|living_street)(_link)?$/;
const roadName = (r, side) => r || (side ? "a side road with no name on the map" : "a road with no name on the map");
const kindWords = c => c ? KINDS[c.kind] || "crossing" : "no mapped crossing";
const sureAcross = (z, err) => !G.unsure && !inDoubt() && G.held == null && z.s0 - G.R.sp > err;
function drivenNear(x, y, maxD) {      // nearest named road for vehicles, and which way it runs
  let b = null, bd = maxD; roadsAll().forEach(w => { if (!DRIVEN.test(w.kind || "") || !w.name) return; for (let i = 1; i < w.pts.length; i++) { const d = ptSeg(x, y, w.pts[i - 1], w.pts[i]); if (d < bd) { bd = d; b = { name: w.name, brg: bearing(...w.pts[i - 1], ...w.pts[i]), d }; } } }); return b;
}
function squareOver(x, y, toward, g = drivenNear(x, y, 15)) { return !g ? toward : [g.brg + 90, g.brg - 90].sort((p, q) => Math.abs(norm180(p - toward)) - Math.abs(norm180(q - toward)))[0]; }
const thenWords = (across, on) => { const t = norm180(on - across); return Math.abs(t) < 20 ? "then straight on" : `then turn ${t < 0 ? "left" : "right"}`; };
function overInfo(z) {       // straight across, the far kerb, and which way to go from there
  const R = G.R, m = R.at((z.s0 + z.s1) / 2), way = bearing(...R.at(z.s0 - 0.5), ...R.at(z.s1 + 0.5)), far = R.at(z.s1);
  // straight over the road; the way the route goes over a side road, and wherever "straight over" would be far off the route: then it is some other road's
  const sq = z.side ? way : squareOver(m[0], m[1], way, z.brg == null ? undefined : { brg: z.brg }), across = Math.abs(norm180(sq - way)) > 50 ? way : sq;
  const p = R.at(z.s1 + 1), t = R.at(z.s1 + 12), on = Math.hypot(t[0] - p[0], t[1] - p[1]) > 3 ? bearing(...p, ...t) : Math.hypot(G.door.x - far[0], G.door.y - far[1]) > 2.5 ? bearing(...far, G.door.x, G.door.y) : across;
  return { across, far, then: thenWords(across, on), bend: norm180(on - across) };
}
function sayRoad(name, text) { const now = Date.now(); (G.roadSaid = G.roadSaid || {})[name] = now; G.roadTalk = now + 6000 + text.length * 70; logEv("road_said", { road: name }); say(text, false); }
function startRoad() {       // what is added to "Guiding to X, N metres."
  const R = G.R, e = PF.est(), err = posErr(e), X = R.stages.filter(z => z.kind === "cross"), names = [...new Set(X.map(z => roadName(z.road, z.side)))];
  if (X.length) { const z = X[0], v = sureAcross(z, err) ? "It's" : "It may be"; if (names.length > 1 || z.s0 - R.sp > ROAD_M) return ` ${v} across ${joinNames(names)}.`;
    (G.roadSaid = G.roadSaid || {})[z.road] = Date.now(); return ` ${v} across ${names[0]}, ${kindWords(z.crossing)}, ${overInfo(z).then}.`; }
  if (!G.unsure && !isRoad(e.x, e.y)) return "";
  const g = drivenNear(e.x, e.y, 25); if (!g) return ""; const c = crossingNear(e.x, e.y, 10); return ` It may be across ${g.name}, ${c ? kindWords(c) : "no mapped crossing here"}.`;
}
function roadAhead(e, err) {      // before a road: said once each time you come to it
  const R = G.R, now = Date.now(), old = n => now - ((G.roadSaid || {})[n] || 0) > 30000, d = G.door;
  const z = R.stages.find(z => z.kind === "cross" && R.sp < z.s1 + 1);
  if (z && z.s0 - R.sp <= ROAD_M) { if (z.armed) return; z.armed = true; const o = overInfo(z); G.over = { across: o.across, far: o.far };
    if (z.side) { const k = z.road || "side road at " + o.far.map(v => Math.round(v / 10)).join(","), on = Math.abs(o.bend) < 50;      // no name: remembered by its place. A bend of under 50 degrees is not called a turn: beside a street, "turn left" could mean into its traffic
      if (old(k)) sayRoad(k, `${roadName(z.road, true)}${sureAcross(z, err) ? "" : " may be ahead"}, ${kindWords(z.crossing)}. Continue straight${on ? "" : ", " + o.then}.`.replace(/^a /, "A ")); return; }
    if (old(z.road)) sayRoad(z.road, `${roadName(z.road)}, ${kindWords(z.crossing)}. ${d.name} ${sureAcross(z, err) ? "is" : "may be"} across the road, ${o.then}.`.replace(/^a /, "A ")); return; }
  // walking straight at a road that is not on the route (last 4 steps): named all the same
  const a = STEPS.slice(-4); if (G.over || a.length < 4 || now - a[3][0] > 1500 || a[3][3] === G.lookedAt) return; G.lookedAt = a[3][3];
  const h = (deg(Math.atan2(a.reduce((s, v) => s + Math.sin(rad(v[1])), 0), a.reduce((s, v) => s + Math.cos(rad(v[1])), 0))) + 360) % 360; if (a.some(v => Math.abs(norm180(v[1] - h)) > 25)) return;
  const here = isRoad(e.x, e.y) ? (drivenNear(e.x, e.y, 15) || {}).name : null;
  for (let s = 1; s <= 10; s += 0.5) { const x = e.x + s * Math.sin(rad(h)), y = e.y + s * Math.cos(rad(h)); if (!isRoad(x, y)) continue;
    const g = drivenNear(x, y, 8); if (!g || g.name === here || !old(g.name)) continue; const t = Math.abs(norm180(2 * (g.brg - h))) / 2; if (t < 50) continue;
    const c = crossingNear(x, y, 10), across = squareOver(x, y, h, g), far = [x + 9 * Math.sin(rad(across)), y + 9 * Math.cos(rad(across))], is = Math.abs(norm180(bearing(x, y, d.x, d.y) - across)) < 85;
    sayRoad(g.name, `${g.name}, ${kindWords(c)}.` + (is ? ` ${d.name} may be across the road, ${thenWords(across, bearing(...far, d.x, d.y))}.` : "")); if (c && is) G.over = { across, far }; return; }
}
function overAim(e, a, err) {      // over a road the ticks point straight across, until you are past it by more than the app could be wrong, or have turned along the street
  const o = G.over; if (!o) return a; const past = (e.x - o.far[0]) * Math.sin(rad(o.across)) + (e.y - o.far[1]) * Math.cos(rad(o.across));
  if (past < -9) { if (past < -30) G.over = null; return a; } if (o.steps == null) o.steps = S.steps;
  const h = STEPS.slice(-4), turned = S.steps - o.steps > 8 && h.length === 4 && h.every(v => { const t = Math.abs(norm180(v[1] - o.across)); return t > 50 && t < 130; });
  if (past > err || turned) { G.over = null; logEv("aim_after_road", { past_m: +past.toFixed(1), turned }); return a; }
  a.brg = (o.across + 360) % 360; return a;
}
const onRoad = (e, q) => Object.assign(routeAim(e, q), { road: true, last: false });
// The position and the route can be on opposite pavements. The way to the next spot on the route is then straight over the street you walk along.
// Unless the route itself crosses that road here, point along the route instead (device-49).
function notOverStreet(e, a) {
  const R = G.R; if (!a.aim || G.arrived) return a; const base = Math.max(R.s, R.sp);
  if (R.stages.some(z => z.kind === "cross" && !z.side && z.s0 < base + LOOK && z.s1 > R.sp - 1) || !roadBetween([e.x, e.y], a.aim)) return a;
  a.brg = wayFrom(...R.at(R.sp), R.stages[R.i]); return a;
}
function routeCue(e, asked) {      // the route, then the road rules on top
  const a = routeStep(e); if (!a || G.arrived || !G.R) return a; notOverStreet(e, a); const err = posErr(e); if (!asked) roadAhead(e, err); return overAim(e, a, err);
}
function routeStep(e) {
  if (!G.R && NW && !(G.tryT && Date.now() - G.tryT < 3000)) { G.tryT = Date.now(); replanFirst(e); }
  const R = G.R, d = G.door; if (!R) return null; const now = Date.now(), err = posErr(e); G.said = G.said || {};
  if (G.arrived) { const m = Math.hypot(d.x - e.x, d.y - e.y); return { brg: bearing(e.x, e.y, d.x, d.y), dist: m, total: m, last: true }; }    // arrived: nothing more to announce
  // where you are along the route: search forward only (a few metres back for wobble); progress R.s never goes back, and moves on
  // only as far as the position is sure of (the projection minus the real error)
  let bs = R.sp, bd = 1e9; for (let s = Math.max(0, R.s - 4); s <= Math.min(R.len, R.sp + 30); s += 0.5) { const p = R.at(s), q = Math.hypot(p[0] - e.x, p[1] - e.y) + Math.abs(s - R.sp) * 0.02; if (q < bd) { bd = q; bs = s; } }
  R.sp = bs; R.off = bd; R.s = Math.max(R.s, Math.min(R.len, bs - err));
  let q = R.stages[R.i];
  if (G.atRoad) {     // at a road or crossing: ticks off until you are over
    const w = G.atRoad, walked = (S.steps - w.steps) * strideNow(), f0 = R.at(w.s1), need = w.approach + (w.s1 - w.s0) * 0.6;
    const over = walked >= need && (R.sp >= w.s1 + 1 || !roadBetween([e.x, e.y], f0) && Math.hypot(e.x - f0[0], e.y - f0[1]) < 4 + err);
    if (!over && walked > need + (w.s1 - w.s0) * 1.5 + 10) { G.atRoad = null; logEv("crossing_unclear", { road: w.road }); G.replanT = 0; replan(e, "crossing not finished"); return routeAim(e, G.R.stages[G.R.i]); }
    if (!over && alongNotOver(w)) { G.atRoad = null; G.doubt = G.notTaken = S.steps; nextTick = 0; logEv("crossing_not_taken", { road: w.road }); G.replanT = 0; replan(e, "walking along the road"); return routeAim(e, G.R.stages[G.R.i]); }
    if (!over) return onRoad(e, q);
    G.atRoad = null; logEv("crossed", { road: w.road, steps: S.steps - w.steps }); R.s = Math.max(R.s, w.s1); nextStage(); nextTick = 0; q = R.stages[R.i];    // the route is not used to move the position
  }
  // either side of a road: keep both until one is clearly right
  if (now - (G.sideT || 0) > 1000) { G.sideT = now; const o = otherSide(e, R.at(Math.min(R.len, R.sp + 2))); const u = G.unsure ? o.f > 0.2 && o.f < 0.85 : o.f > 0.35 && o.f < 0.85; G.sideN = o.f >= 0.8 ? (G.sideN || 0) + 1 : 0; if (u !== !!G.unsure) logEv("which_pavement", u ? "not sure" : "clear"); G.unsure = u; G.side = u ? o : null; if (o.f < 0.35) G.held = null;
    if (G.sideN >= 5) { G.sideN = 0; const n = R.at(R.sp), over = walkedOver(n[0], n[1], o.x, o.y);
      if (!over && G.held == null) { G.held = S.steps; logEv("route_side_held", { share: +o.f.toFixed(2) }); }      // the position moved over the road but the person did not: keep the route
      if (over || S.steps - G.held >= HOLD_STEPS) { if (!over) G.doubt = S.steps; G.held = null; replan(e, "other side of the road", o.x, o.y); return routeAim(e, G.R.stages[G.R.i]); } } }
  if (!G.told) announceRoute(true);
  // left the route: plan again from where you are (never pull you back to it)
  if (!G.unsure && G.held == null && R.off > Math.max(9, 2 * err)) { if (!G.offT) G.offT = now; if (now - G.offT > 4000) { G.offT = 0; replan(e, "off the route"); return routeAim(e, G.R.stages[G.R.i]); } } else G.offT = 0;
  if (q.kind === "cross") {        // a road to cross ahead: ticks stop and it says what is there
    const ahead = q.s0 - R.sp, sure = err <= CROSS_ERR && !inDoubt() && G.held == null && (!G.unsure || ahead <= 5) && R.sp < q.s1 + 1, near = R.off < Math.max(6, 2 * err);
    if (R.sp >= q.s1 + 1 && !roadBetween([e.x, e.y], R.at(q.s1 + 1))) {      // already behind: never announced as ahead
      logEv("crossing_passed", { road: q.road, ahead_m: +ahead.toFixed(1) }); nextStage(); return routeAim(e, R.stages[R.i]); }
    if (!sure && near && ahead <= Math.min(25, Math.max(5, err + 2))) {
      // at the kerb by its own reckoning: the ticks pause here too, unless you have just walked past this road without crossing
      if (ahead <= 5 && R.sp < q.s1 + 1 && !(S.steps - G.notTaken < HOLD_STEPS)) { logEv("kerb_general", { road: q.road }); G.atRoad = { steps: S.steps, s0: q.s0, s1: q.s1, road: q.road, approach: Math.max(0, ahead), general: true }; return onRoad(e, q); }
    }
    else if (sure && ahead <= Math.max(5, err + 2) && R.off < Math.max(6, 2 * err)) {
      logEv("at_kerb", { road: q.road, crossing: q.crossing && q.crossing.id, ahead_m: +ahead.toFixed(1), err_m: +err.toFixed(1) });
      G.atRoad = { steps: S.steps, s0: q.s0, s1: q.s1, road: q.road, approach: Math.max(0, ahead) }; return onRoad(e, q);
    }
  }
  if (TURN_SPEECH) turnCue(R, err);
  if (G.held != null) { const a = routeAim(e, q); a.brg = wayFrom(...R.at(R.sp), q); a.unsure = true; return a; }
  return G.unsure ? sideAim(e, q) : routeAim(e, q);
}
// The way along the route from a spot: the route's own direction, or straight to its end when that is close.
function wayFrom(x, y, q) {
  const R = G.R, stop = R.len; let bs = R.sp, bd = 1e9;
  for (let s = Math.max(0, R.s - 4); s <= Math.min(stop, R.sp + 30); s += 0.5) { const p = R.at(s), d = Math.hypot(p[0] - x, p[1] - y); if (d < bd) { bd = d; bs = s; } }
  const p = R.at(bs), t = R.at(Math.min(stop, bs + LOOK)); if (Math.hypot(t[0] - p[0], t[1] - p[1]) >= 3) return bearing(...p, ...t);
  const u = q.kind === "door" ? [G.door.x, G.door.y] : t; return bearing(x, y, ...u);
}
// Not sure which side of a road you are on: weigh the way along the route from each side. The ticks always carry on.
function sideAim(e, q) {
  const R = G.R, a = routeAim(e, q), o = G.side; a.unsure = true; if (!o || !(o.f > 0 && o.f < 1)) return a;
  const here = [(e.x - o.f * o.x) / (1 - o.f), (e.y - o.f * o.y) / (1 - o.f)], b1 = wayFrom(...here, q), b2 = wayFrom(o.x, o.y, q), apart = Math.abs(norm180(b1 - b2));
  if (apart > 120) { a.brg = o.f > 0.5 ? b2 : b1; return a; }      // opposite ways: the likelier side
  a.brg = (deg(Math.atan2((1 - o.f) * Math.sin(rad(b1)) + o.f * Math.sin(rad(b2)), (1 - o.f) * Math.cos(rad(b1)) + o.f * Math.cos(rad(b2)))) + 360) % 360; return a;
}
function replanFirst(e) { const R = planRoute(G.door, e.x, e.y); logEv("route", { why: "start", found: !!R, metres: R && Math.round(R.len) }); if (R) { G.R = R; logEv("route_stages", R.stages.map(stageGoalFor)); } }
// where the ticks point: a spot LOOK metres ahead on the route (never behind your progress; on across a road),
// brought nearer if a building is in the way. The distance given is what is left of the route.
function routeAim(e, q) {
  const R = G.R, total = Math.max(0, R.len - Math.max(R.s, R.sp)), base = Math.max(R.s, R.sp), stop = R.len;
  const last = !R.stages.slice(R.i).some(z => z.kind === "cross"); let s = Math.min(stop, base + LOOK), t = R.at(s);
  while (s > base + 1 && !clearView(e.x, e.y, t[0], t[1])) { s -= 1; t = R.at(s); }
  if (last && total < 3 && Math.hypot(G.door.x - e.x, G.door.y - e.y) < 4) t = [G.door.x, G.door.y];
  const dist = last ? Math.max(total, Math.min(total + R.off, Math.hypot(G.door.x - e.x, G.door.y - e.y))) : total;
  return { brg: bearing(e.x, e.y, t[0], t[1]), dist, total: dist, last, aim: t };
}
function stageNow() {        // MAIN while guiding with a road still to cross: where the door is, and which road
  const R = G.R, z = R.stages.find(z => z.kind === "cross" && R.sp < z.s1 + 1); if (!z || S.heading == null) return null;
  const a = routeCue(PF.est(), true); if (!a) return null; const w = steerWords(norm180(a.brg - S.heading));
  return `${G.door.name} is ${w}, ${spoken(a.total)}. It ${sureAcross(z, posErr(PF.est())) ? "is" : "may be"} across ${roadName(z.road, z.side)}.`;
}

// ================================================================ stride (since device-52 also learnt from GPS, only while GPS can be trusted: see stepLen)
// Average adult stride, adjusted for walking pace: quicker steps are usually longer
// (stride ~ 0.36 + 0.19 x steps per second, a common published fit). Also learnt is a small
// overall scale, and only from reliable evidence: the known distance between two surveyed doors you confirmed
// with I'M AT THE DOOR, walked fairly straight with no other position fix in between.
const stepHeads = [], stepTimes = [];
function cadence() {
  const now = Date.now(), r = stepTimes.filter(t => now - t < 6000);
  if (r.length < 5 || now - r[r.length - 1] > 1500) return null;
  const c = (r.length - 1) / ((r[r.length - 1] - r[0]) / 1000);
  return c > 1.0 && c < 3.0 ? c : null;
}
function strideNow() { const cad = cadence(), pace = cad ? Math.max(0.5, Math.min(0.9, 0.36 + 0.19 * cad)) : 0.70; return pace * (prefs.stride_scale || 1) * (prefs.step_gps || 1); }
const strideSource = () => "average, adjusted for walking pace" + (prefs.stride_scale_n ? `, scaled x${(prefs.stride_scale || 1).toFixed(2)} from ${prefs.stride_scale_n} door-to-door walk${prefs.stride_scale_n > 1 ? "s" : ""}` : "") + (prefs.step_gps_n ? `, own step x${prefs.step_gps.toFixed(2)} from GPS over ${prefs.step_gps_n} steps` : "");
function onGps(p) {
  const t = Date.now(), c = p.coords;
  S.gps = { t, lat: c.latitude, lon: c.longitude, acc: c.accuracy, spd: c.speed, hdg: c.heading };
  rec("gps", [t, +c.latitude.toFixed(7), +c.longitude.toFixed(7), Math.round(c.accuracy * 10) / 10, c.speed == null ? null : +c.speed.toFixed(2), c.heading == null ? null : Math.round(c.heading)]);
  headingFromGps(S.gps); motionCheck(); if (GD) { gpsMotion(S.gps); PF.gps(S.gps); walkCheck(S.gps); }
}
function onStep(t) {
  S.steps++; rec("step", t); stepTimes.push(t); if (stepTimes.length > 30) stepTimes.shift();
  if (S.heading == null || !GD) return;
  PF.step(S.heading + (CM.bad ? 0 : WK.off)); STEPS.push([t, S.heading, strideNow(), S.steps]); if (STEPS.length > 80) STEPS.shift();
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
setTimeout(() => { const h = $("mapTitle"); if (h) h.focus({ preventScroll: true }); }, 300);
// first tap anywhere unlocks sound and asks for compass and motion
document.addEventListener("click", function firstTap() { document.removeEventListener("click", firstTap, true); startSensors(); }, true);
async function keepAwake() { try { if ("wakeLock" in navigator && !(S.wake && !S.wake.released)) S.wake = await navigator.wakeLock.request("screen"); } catch (e) {} }
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && G.active) keepAwake(); });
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
  LOC.id = navigator.geolocation.watchPosition(p => { if (gen !== LOC.gen) return; locState("ok"); onGps(p); ownFix(p); },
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
function tellVO(text, wait = 60) { const L = $("gLive"), k = tellVO.n = (tellVO.n || 0) + 1; L.textContent = ""; setTimeout(() => { if (k === tellVO.n) L.textContent = text; }, wait);
  setTimeout(() => { if (k === tellVO.n && L.textContent === text) L.textContent = ""; }, wait + 7000); }
function locTell() { if (ownOpen()) return; LOC.told = NEAR.told = true; toast(locWords(), 9000, true); tellVO(locWords()); }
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
  }).concat(features.filter(f => f.properties.own).map(ownDoor));
}
// one of the user's own doors, for guiding: a point, always unconfirmed, with no wall known
function ownDoor(f) { const [lon, lat] = f.geometry.coordinates, [x, y] = ll2xy(lat, lon);
  return { id: f.properties.id, osm_id: null, name: f.properties.name, own: true, x, y, info: { x, y, out: [0, 0], fdir: [0, 0], frontage: [[x, y], [x, y]] }, lat, lon, method: "own", confidence: null, colour: null, status: "unconfirmed", street: null, building_type: null }; }
function whereAmI() {
  if (PF.ready()) { const e = PF.est(); return { x: e.x, y: e.y, sd: e.sd }; }
  if (S.gps && O) { const [x, y] = ll2xy(S.gps.lat, S.gps.lon); return { x, y, sd: S.gps.acc }; }
  return null;
}
function nearest(n) {
  const me = whereAmI(); if (!me) return [];
  return doorsList().filter(d => !d.info.ways).map(d => Object.assign(d, { dist: Math.hypot(d.x - me.x, d.y - me.y) })).sort((a, b) => a.dist - b.dist).slice(0, n);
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
  if (a < 15) return "straight ahead"; if (a < 45) return "slightly to your " + s; if (a < 110) return "to your " + s; return "behind you"; }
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
  if (!PF.ready()) say(`Guiding to ${d.name}.` + (LOC.state === "waiting" && !locLate() ? " Finding your position." : " " + locWords()), true);
  clearInterval(loop); loop = setInterval(tickLoop, 100);
}
const replanLate = () => logEv("route", "walking map not ready");
function intro() {
  const e = PF.est(); if (G.door.info.ways) { G.door = nearestWay(G.door, e); const w = G.door, m = G.att.meta.door; if (w.wayId) { Object.assign(m, { way_in: w.wayId, lat: w.lat, lon: w.lon, frontage: w.info.frontage, out: w.info.out }); logEv("way_in", w.wayId); } }
  const d = G.door;
  if (!NW || NW.ak !== GUIDE_AREA) replanLate();
  routeCue(e); if (!G.told) say(`${guidingTo(d)}, ${spoken(G.R ? G.R.len - G.R.s : Math.hypot(d.x - e.x, d.y - e.y))}.${doorNote(d)}`, true);
}
function spokenUpdate() {
  if (!PF.ready()) { say(`${G.door.name}. ` + (LOC.state === "waiting" && !locLate() ? "Still finding your position." : locWords())); return; }
  if (G.R) { const t = stageNow(); if (t) { say(t); return; } }
  const d = G.door, e = PF.est(), R = G.R ? (G.unsure ? sideAim : routeAim)(e, G.R.stages[G.R.i]) : route(d, e);
  say(`${d.name}, ${Math.round(R.dist)} metres` + (S.heading == null ? "" : ", " + steerWords(norm180(R.brg - S.heading))) + ".");
  rec("hint", [Date.now(), +R.dist.toFixed(1), S.heading == null ? null : Math.round(S.heading)]);
}
const TICK_VOL = 0.6, TICK_VOL_TALK = 0.15;      // ticks carry on under speech, quieter so the words can be heard
const soundHeld = () => SPEAKING && AC && AC.state !== "running";      // the phone has paused our sound for the voice: ticks queued now would all play at once afterwards
// what good GPS says about the door. A door someone added has no shopfront direction: plain distance only
function gpsMean(ms) { const t = Date.now(), w = GH.filter(q => t - q.t < ms); if (w.length < 3 || TR.v < 0.6 || !gpsNow()) return null;
  let x = 0, y = 0; w.forEach(q => { const p = ll2xy(q.lat, q.lon); x += p[0] / w.length; y += p[1] / w.length; }); return { x, y, still: w.every(q => q.spd != null && q.spd >= 0 && q.spd < 0.35) }; }
function gpsAtDoor(d, m) { const p = gpsMean(3600); return !!p && Math.hypot(p.x - d.x, p.y - d.y) < m && (d.own || Math.abs(alongOf(d, p)) < 3); }
const gpsStays = d => { const p = gpsMean(3600); return !!p && (gpsAtDoor(d, 6) || p.still && Math.hypot(p.x - d.x, p.y - d.y) < 9); };      // arrived, and good GPS says you are still there
const nearDoor = (d, e) => { const p = gpsMean(3600); return !!p && p.still && Math.hypot(e.x - d.x, e.y - d.y) < 7 && gpsAtDoor(d, 6); };
function gpsShort(d) { const p = gpsMean(2500); return !!p && !p.still && S.gps.spd > 0.4 && Math.hypot(p.x - d.x, p.y - d.y) > 5 + S.gps.spd * 1.2; }      // still walking, and good GPS says there is a way to go
function tickLoop() {
  if (!G.active) return;
  const now = Date.now(), d = G.door;
  if (!PF.ready()) {                       // no position yet: slow, steady ticks so it's never silent
    if (!soundHeld() && now + 100 >= nextTick) { if (nextTick < now - 50) nextTick = now; beep(440, 0.05, SPEAKING ? 0.1 : 0.4, Math.max(0, (nextTick - now) / 1000), "square", "tick finding_position"); lastTickT = now; nextTick += 1000; }
    return;
  }
  if (!G.introDone) { G.introDone = true; intro(); }
  const e = PF.est(), Q = routeCue(e), R = Q || route(d, e), dist = Q && !Q.last ? Q.total : R.dist, near = R.dist;   // near = to the next point, dist = to the door
  const rb = S.heading == null ? 0 : norm180(R.brg - S.heading);
  if (now - (G.lastEstRec || 0) > 1000) { G.lastEstRec = now; rec("est", [now, +e.x.toFixed(2), +e.y.toFixed(2), +e.sd.toFixed(2)]); }
  const moved = PF.stepsSinceReset > 2 || now - G.t0 > 8000;
  if (moved && !R.road) G.minDist = Math.min(G.minDist, dist);
  if (G.arrived && dist > 4 && !gpsStays(d)) { G.arrived = false; G.minDist = dist; logEv("arrival_undone", +dist.toFixed(1)); }
  if (!G.arrived && !soundHeld() && now + 100 >= nextTick) {
    if (nextTick < now - 50) nextTick = now;
    beep(pitchFor(rb), 0.07, SPEAKING ? TICK_VOL_TALK : TICK_VOL, Math.max(0, (nextTick - now) / 1000), "triangle", "tick " + Math.round(rb) + "deg" + " " + near.toFixed(1) + "m gap" + tickGap(near));
    lastTickT = now; nextTick += tickGap(near);
  }
  const band = dist > 20 ? 99 : dist > 10 ? 20 : dist > 5 ? 10 : 5;
  if (G.lastBand == null) G.lastBand = band; else if (band < G.lastBand) { G.lastBand = band; if (DEV.state !== "pick" && !R.road && !G.over && !(now < G.roadTalk)) say(`${d.name}, ${Math.round(dist)} metres.${band <= 10 ? doorNote(d) : ""}`, false); }   // distance along the route
  if (Q && (!Q.last || Q.unsure)) return;    // a road still to cross, or not sure which side of it you are: no arrival yet
  // arrival: within 1.5 m, or you got within 3 m and are now walking away from it (you've reached and passed it)
  if (!G.arrived && moved) {
    if (!G.nearSaid && dist >= 1.5 && nearDoor(d, e)) { G.nearSaid = true; logEv("near_door", { app_m: +dist.toFixed(1), gps_acc_m: Math.round(S.gps.acc) }); say(`${d.name} is within about 5 metres.`, false); }      // once in a walk; the ticks carry on
    if (gpsShort(d)) return;
    if (dist < 1.5) arrive("within_1_5m", e, dist);
    else if (G.minDist < 3 && dist > G.minDist + 1.2) arrive("passed_closest_" + G.minDist.toFixed(1) + "m", e, dist);
  }
}
function arrive(why, e, dist) {
  G.arrived = true; const d = G.door, again = G.arrivedSaid; G.arrivedSaid = true; chime();
  if (!again) setTimeout(() => say(`${arrivedAt(d)}${doorNote(d)}`, false), 900);
  const [la, lo] = xy2ll(e.x, e.y);
  G.att.meta.arrival = { t: new Date().toISOString(), why, est: { x: +e.x.toFixed(2), y: +e.y.toFixed(2), lat: +la.toFixed(7), lon: +lo.toFixed(7), sd: +e.sd.toFixed(2) },
    est_to_map_door_m: +dist.toFixed(2), est_along_m: +alongOf(d, e).toFixed(2), est_out_m: +sideOf(d, e).toFixed(2), heading: S.heading, steps_since_reset: PF.stepsSinceReset,
    gps: S.gps ? { lat: S.gps.lat, lon: S.gps.lon, acc: S.gps.acc, age_s: (Date.now() - S.gps.t) / 1000 } : null };
  logEv("arrived", why);
}
function endAttempt(outcome) {
  clearInterval(loop); loop = null;
  if (G.att) { G.att.meta.result = Object.assign({ t: new Date().toISOString() }, outcome); G.att.meta.ended = new Date().toISOString();
    const a = Object.assign({}, G.att.meta, { log: G.att.log, at_door: G.att.at_door }); if (guidingOwn()) ownWalkPut(a); else SES.attempts.push(a); }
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
  if (d.own) { SES.lastTruth = null; return; }      // unconfirmed, and private: never used to measure stride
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
  Object.assign(s, { ground_truth: true, build: BUILD, guided_to: guided && (d.own || !guided.own) ? { id: guided.id, name: guided.name } : null, same_as_guided: guided ? guided.id === d.id : null,
    orientation: { alpha: S.alpha == null ? null : Math.round(S.alpha), beta: S.tilt ? S.tilt[0] : null, gamma: S.tilt ? S.tilt[1] : null, compass: S.heading == null ? null : Math.round(S.heading), compass_acc: S.headAcc },
    door_estimate: { lat: d.lat, lon: d.lon, method: d.method, confidence: d.confidence, status: d.status, building_type: d.building_type, frontage: d.info.frontage, out: d.info.out, survey: d.method === "survey" },
    arrival_chime: guided && (d.own || !guided.own) && G.att.meta.arrival ? G.att.meta.arrival : null });
  persist();
  refineStride(d);
  if (G.active) endAttempt({ outcome: "user_at_door", door_id: d.own && !guided.own ? null : d.id, door_name: d.own && !guided.own ? "your own door" : d.name, same_as_target: guided.id === d.id });
  // you're at this door: use it to correct the position (firmly if the door was surveyed, gently if it's an estimate)
  const o = d.info.out;
  if (d.method === "survey" || d.confirmed_visits >= 2) { PF.init(d.x + o[0] * 0.8, d.y + o[1] * 0.8, 1.5, "at_door: " + d.name, 6); } else { PF.P.forEach(p => { p.x += gauss() * 3; p.y += gauss() * 3; }); PF.lastGpsUse = 0; logEv("press_unconfirmed_door", d.name); }
}

// ================================================================ what the buttons do
const DEV = { state: "idle", list: [], idx: 0 };   // state: idle | guiding | pick. Doors to guide to are chosen on the map only (device-23)
function devLog(what) { rec("btn", [Date.now(), what, DEV.state]); }
function clickSnd() { beep(1800, 0.012, 0.25, 0, "square", "press_click"); }
function noPosition() { askAgain("button"); if (LOC.state !== "ok" && (LOC.state !== "waiting" || locLate())) { say(locWords()); return; } say(GD ? "Finding your position. Try again in a moment." : "Still loading the map. Try again in a moment."); }
function mainClick() {
  if (DEV.state === "pick") { const d = DEV.list[DEV.idx]; DEV.state = "idle"; atDoorConfirmed(d); say(`Saved: at ${d.name}.`); afterGuide(); return; }
  if (DEV.state === "guiding") { spokenUpdate(); return; }
  if (!whereAmI()) askAgain("button");
  say(whereWords2());                                    // not guiding: where you are
}
// Where am I: which way you face, the named roads beside you, and the nearest corner.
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
  const near = doorsList().filter(d => !d.own && !d.info.ways).map(d => ({ name: d.name, x: d.x, y: d.y, d: Math.hypot(d.x - me.x, d.y - me.y) })).filter(s => s.d <= 60 && s.name !== skip).sort((a, b) => a.d - b.d);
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
  const js = (GD.corners || GD.junctions).map(j => ({ names: j.names.filter(n => !/^unnamed /.test(n)), x: j.x, y: j.y, d: Math.hypot(j.x - me.x, j.y - me.y) })).filter(j => j.names.length > 1).sort((a, b) => a.d - b.d);
  if (js.length && js[0].d <= 300) { const j = js[0];
    if (j.d < Math.max(3, me.sd)) out.push(`You are at the corner of ${joinNames(j.names)}.`);     // too close to say which way it is
    else out.push(`Nearest corner is ${joinNames(j.names)}, ${Math.round(j.d)} metres` + (known ? `, ${quarter(norm180(bearing(me.x, me.y, j.x, j.y) - S.heading))}.` : ".")); }
  return out.join(" ");
}
function mainHold() {
  if (DEV.state === "guiding") { endAttempt({ outcome: "stopped" }); DEV.state = "idle"; say("Guidance stopped."); afterGuide(); return; }
  if (DEV.state === "pick") { DEV.state = DEV.before || "idle"; say("Cancelled."); return; }
  say("Map."); showMap();
}
function atDoorStart(quiet) {     // quiet: VoiceOver reads the list itself
  DEV.before = DEV.state === "pick" ? DEV.before : DEV.state;
  let L = nearest(8);
  if (G.active && G.door) L = [G.door].concat(L.filter(x => x.id !== G.door.id)).slice(0, 8);
  if (!L.length) { noPosition(); return; }
  DEV.state = "pick"; DEV.list = L; DEV.idx = 0;
  if (!quiet) say("Which door? " + L.slice(0, 4).map(d => d.name).join(". ") + ".");
}
function mapBtnState() { const b = $("dMapBtn"); if (b) b.hidden = !!(G.active || pendingStart || DEV.state === "pick" || leaving); }   // no map while guiding
setInterval(mapBtnState, 300);
// the top of the page: the door's name, and whether your position is known yet
let topKey = null, asking = false;      // asking: "Stop guiding?" is on the screen
function drawTop() {
  const name = G.active ? G.door.name : pendingStart ? pendingStart.name : "", state = G.active ? (G.arrived ? "Arrived" : PF.ready() ? "Guiding" : "Finding your position") : pendingStart ? "Starting" : leaving ? "Finished" : "Not guiding";
  $("gTop").hidden = DEV.state === "pick"; $("gPage").classList.toggle("done", !!leaving); const key = name + "|" + state; if (key === topKey) return; topKey = key; if (name || !leaving) $("gName").textContent = name; $("gState").textContent = state;
}

// ================================================================ screens
function showDevice() { $("mapScreen").setAttribute("aria-hidden", "true"); $("mapScreen").inert = true; $("devScreen").classList.add("on"); $("devScreen").removeAttribute("aria-hidden"); closeCard(); voDraw(); setTimeout(() => $("voTitle").focus({ preventScroll: true }), 50); }

// ================================================================ the guiding page: a plain button for each action, the same with and without VoiceOver
// (names starting with vo are from when only VoiceOver had these buttons; walks are still recorded under the same names)
let voWait = null, pickAt = 0, askAt = 0;
function voDraw() {
  drawTop();
  if (voWait) return;                                     // still speaking after a press: leave the buttons where they are for now
  const pick = DEV.state === "pick", on = !!(G.active || pendingStart), box = $("voPick");
  if (!on || pick) asking = false;
  $("voMain").hidden = pick || asking; box.hidden = !pick; $("voAsk").hidden = !asking;
  $("voDoor").hidden = $("voStop").hidden = $("voAt").hidden = $("voHelp").hidden = !on;   // not guiding: only Where am I, Map, and Export after a walk
  const key = pick ? DEV.list.map(d => d.id).join(",") : ""; if (box.dataset.key === key) return; box.dataset.key = key;
  const L = $("voDoors"); L.textContent = "";
  if (pick) DEV.list.forEach(d => { const b = document.createElement("button"); b.className = "gb"; b.textContent = d.name;
    b.onclick = () => Date.now() - pickAt > 700 && voPress("saved", () => { if (DEV.state !== "pick") return; const i = DEV.list.findIndex(x => x.id === d.id); if (i < 0) return; DEV.idx = i; mainClick(); voThen("voTitle"); }); L.appendChild(b); });
}
function voPress(what, f) { if (voWait) return; beginNow(); clickSnd(); devLog("vo_" + what); f(); mapBtnState(); voDraw(); }
// a button that disappears once pressed: wait for the app to finish speaking, then change the buttons and move VoiceOver
function voThen(id) {
  const t0 = Date.now(); clearInterval(voWait);
  voWait = setInterval(() => { if (leaving) return; const t = Date.now() - t0; if (t < 300 || SPEAKING && t < 4000) return;
    clearInterval(voWait); voWait = null; voDraw(); if ($("devScreen").classList.contains("on")) $(id).focus({ preventScroll: true }); }, 100);
}
$("voDoor").onclick = () => voPress("where_is_door", () => { if (G.active) spokenUpdate(); });
$("voWhere").onclick = () => voPress("where_am_i", () => say(whereWords2()));
$("voAt").onclick = () => voPress("at_door", () => { atDoorStart(true); if (DEV.state === "pick") { pickAt = Date.now(); $("devScreen").scrollTop = 0; voDraw(); setTimeout(() => $("voPickTitle").focus({ preventScroll: true }), 50); } });
// Stop asks first, so a brush of the hand can't end a walk. The ticks carry on meanwhile. Yes does nothing for the first 0.7 seconds, so pressing twice by mistake is harmless
const focusSoon = id => setTimeout(() => $(id).focus({ preventScroll: true }), 50);
$("voStop").onclick = () => voPress("stop_ask", () => { if (DEV.state === "guiding") { asking = true; askAt = Date.now(); $("devScreen").scrollTop = 0; focusSoon("voAskTitle"); } });
$("voStopYes").onclick = () => Date.now() - askAt > 700 && voPress("stop", () => { if (DEV.state === "guiding") { mainHold(); voThen("voTitle"); } });
$("voStopNo").onclick = () => voPress("stop_no", () => { asking = false; focusSoon("voStop"); });
$("voCancel").onclick = () => voPress("cancel", () => { if (DEV.state === "pick") { mainHold(); voThen("voTitle"); } });
// Instructions while guiding: an ordinary full page, not a pop-up. VoiceOver is moved onto it first, and only then is the device
// page behind it switched off (switching it off first can leave VoiceOver stranded on an iPhone)
const helpOpen = () => $("dHelp").classList.contains("open");
$("voHelp").onclick = () => { devLog("vo_instructions"); $("dHelp").classList.add("open"); $("dHelp").scrollTop = 0; $("dHelpTitle").focus({ preventScroll: true });
  setTimeout(() => { if (!helpOpen()) return; if (!$("dHelp").contains(document.activeElement)) $("dHelpTitle").focus({ preventScroll: true }); $("devScreen").inert = true; }, 400); };
function closeHelp() { $("devScreen").inert = false; $($("voHelp").hidden ? "voTitle" : "voHelp").focus({ preventScroll: true }); $("dHelp").classList.remove("open"); }
$("dHelpClose").onclick = $("dHelpTop").onclick = closeHelp;
document.addEventListener("keydown", e => { if (e.key === "Escape" && $("dHelp").classList.contains("open")) closeHelp(); });
setInterval(() => { if ($("devScreen").classList.contains("on")) voDraw(); }, 300);
function showMap() { if (pendingStart) { clearTimeout(pendingStart.h); pendingStart = null; } $("devScreen").classList.remove("on"); $("devScreen").setAttribute("aria-hidden", "true"); $("mapScreen").removeAttribute("aria-hidden"); $("mapScreen").inert = false; DEV.state = "idle"; refreshPins(true); findHide(); setTimeout(() => $("mapTitle").focus({ preventScroll: true }), 50); }

// ---- map: vector map (sharp at every zoom, rotates with two fingers). OpenStreetMap data via OpenFreeMap.
const map = new maplibregl.Map({ container: "map", style: "https://tiles.openfreemap.org/styles/liberty", center: [AREAS[AREA].lon, AREAS[AREA].lat], zoom: 17, minZoom: 4, maxZoom: 22,
  pitchWithRotate: false, touchPitch: false, maxPitch: 0, attributionControl: false });
map.touchZoomRotate.enableRotation(); map.dragRotate.enable(); map.keyboard.enable();
map.addControl(new maplibregl.NavigationControl({ showZoom: false, visualizePitch: false }), "top-left");   // compass: tap to turn north up again
map.getCanvas().setAttribute("aria-hidden", "true"); map.getCanvas().tabIndex = -1;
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
let crossFor = null;      // the crossings from OpenStreetMap: small blue dots, for looking at (filled = controlled or zebra)
function drawCrossings() {
  crossFor = NW.ak; const fc = { type: "FeatureCollection", features: NW.crossings.map(c => { const [la, lo] = xy2ll(c.x, c.y); return { type: "Feature", properties: { k: c.kind }, geometry: { type: "Point", coordinates: [lo, la] } }; }) };
  if (map.getSource("crossings")) { map.getSource("crossings").setData(fc); return; }
  map.addSource("crossings", { type: "geojson", data: fc });
  map.addLayer({ id: "crossings", type: "circle", source: "crossings", minzoom: 14.5, paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 15, 3, 19, 7], "circle-stroke-width": 2, "circle-stroke-color": "#0a5bd3", "circle-color": ["match", ["get", "k"], ["controlled", "zebra"], "#0a5bd3", "#ffffff"] } });
}
function ourBuildings() {
  // crossing dots on the map: test pages only (no new things on the live map without asking)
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
function pinLabel(f) { const m = pinMeta(f), n = f.properties.name + (f.properties.own ? ", your door" : ""); return m ? `${n}, ${m}` : n; }
function drawPin(f) {
  const p = f.properties, el = document.createElement("div");
  // The pins are for looking at. VoiceOver uses the door list instead (nearest first, wherever the map is).
  el.className = p.own ? "pin own" : "pin"; el.setAttribute("aria-hidden", "true"); el.innerHTML = p.own ? '<svg width="38" height="38" viewBox="0 0 24 24"><path d="M12 1.8l3.1 6.6 7.2.9-5.3 5 1.4 7.1L12 17.9l-6.4 3.5L7 14.3 1.7 9.3l7.2-.9z"/></svg>' : "<span></span>";
  el.addEventListener("click", ev => { ev.stopPropagation(); openCard(f, false); });
  const m = new maplibregl.Marker({ element: el }).setLngLat(f.geometry.coordinates).addTo(map);
  pins[p.id] = { m, f, el };
}
function drawPins() { features.forEach(drawPin); refreshPins(true); }
// ---- the doors panel above the map: search, then the doors near you (device-30). One list for everyone, made of ordinary buttons.
// Nothing here changes by itself once it is listed: the nearby list only on Refresh, the results only on Search. The one exception is the
// very first list, which appears under its message when the first position arrives (there is nothing in it to be reading before that).
const NEAR_M = 200, PAGE = 20, NEAR = { list: null, shown: 0, busy: false, told: false }, FIND = { gen: 0 };
const doorCount = n => `${n} door${n === 1 ? "" : "s"}`, setText = (el, t) => { if (el.textContent !== t) el.textContent = t; el.hidden = !t; };
const doorLabel = f => fixUnits(pinLabel(f)), distOf = (me, f) => llDist(me, f.geometry.coordinates[1], f.geometry.coordinates[0]);
function doorItem(f, label) { const li = document.createElement("li"), b = document.createElement("button"); b.type = "button"; b.className = "door"; b.textContent = label; if (f.properties.own) b.dataset.own = f.properties.id; b.onclick = () => openCard(f, b); li.appendChild(b); return li; }
function refreshPins() {      // called every 2 seconds and when the location changes: messages only, never the lists
  if (!NEAR.list && !NEAR.busy) {
    if (myLL() && doorsLoaded && features.length) { nearMake(); if (NEAR.told && findOpen() && !ownOpen() && document.activeElement !== $("findBox") && !$("instr").classList.contains("open")) tellVO(nearWords()); }
    else setText($("nearMsg"), nearWords());
  }
  if (sel) { $("cMeta").textContent = pinMeta(sel) || locShort(); if (!selViaSR) guideLabel(); }      // chosen from a list: the Guide button keeps the words it had when VoiceOver landed on it
}
function nearWords() {
  if (NEAR.list) { const n = NEAR.list.length; return (DOORS_FAILED.size === Object.keys(AREAS).length ? "Only your own doors could be loaded. Check your connection, then reload the page. " : "") + (!n ? "No doors within 200 metres of you. You can still search the whole town." : `${doorCount(n)} within 200 metres.` + (NEAR.shown < n ? ` Showing the nearest ${NEAR.shown}.` : "")); }
  if (myLL()) return doorsLoaded ? "Could not load the doors. Check your connection, then reload the page." : "Loading the doors.";
  return locWords() + (LOC.state !== "waiting" || locLate() ? " Then press Refresh. You can still search by name." : " The doors near you will be listed here.");
}
function nearMake() {         // a new list, from where you are now
  const me = myLL(); if (!me || !doorsLoaded || !features.length) return false;
  NEAR.list = features.map(f => ({ f, d: distOf(me, f) })).filter(x => x.d <= NEAR_M).sort((a, b) => a.d - b.d).map(x => ({ f: x.f, label: doorLabel(x.f) }));
  NEAR.shown = 0; $("nearList").textContent = ""; nearMore(); $("btnMore").hidden = NEAR.shown >= NEAR.list.length; return true;
}
function nearMore() {         // the next 20; gives back the first new button
  const L = $("nearList"), k = NEAR.shown; NEAR.list.slice(k, k + PAGE).forEach(x => L.appendChild(doorItem(x.f, x.label)));
  NEAR.shown = Math.min(k + PAGE, NEAR.list.length); L.hidden = !NEAR.shown; setText($("nearMsg"), nearWords());
  return L.children[k] && L.children[k].firstChild;
}
// the first tap may have just asked for the compass: give it a moment, so the words can be "ahead on your left"
async function compassSettled() {
  const nap = ms => new Promise(ok => setTimeout(ok, ms)); if (S.starting) await Promise.race([S.starting, nap(15000)]);
  for (let i = 0; i < 10 && S.perm.orient === "granted" && !compassLive(); i++) await nap(100);
}
$("btnMore").onclick = () => { const b = nearMore(); if (b) b.focus(); $("btnMore").hidden = NEAR.shown >= NEAR.list.length; };      // move first, then take the button away
$("btnRefresh").onclick = async () => {
  if (NEAR.busy) return; NEAR.busy = true; try { await compassSettled(); } finally { NEAR.busy = false; }
  if (!myLL()) { NEAR.told = true; tryLocation(); return; }
  if (nearMake()) tellVO("Updated. " + nearWords()); else { setText($("nearMsg"), nearWords()); tellVO(nearWords()); }
};
// ---- search: the whole town you are in (or last used). St Albans is two areas in the files but one town to search.
const townKeys = () => { const k = areaHere() || AREA; return k.startsWith("stalbans") ? ["stalbans", "stalbans_south"] : [k]; };
const plain = s => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/['\u2018\u2019`]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").replace(/\bsaint\b/g, "st").trim();
const LITTLE = new Set(["the", "and", "of", "at", "a"]);
const wordsOf = s => { const w = plain(s).split(" ").filter(Boolean), k = w.filter(x => !LITTLE.has(x)); return k.length ? k : w; };
function slips(a, b) {        // how many letters are wrong, missing, extra or swapped
  let p2 = null, p = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { const r = [i]; for (let j = 1; j <= b.length; j++) { const same = a[i - 1] === b[j - 1] ? 0 : 1; r[j] = Math.min(p[j] + 1, r[j - 1] + 1, p[j - 1] + same);
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) r[j] = Math.min(r[j], p2[j - 2] + 1); } p2 = p; p = r; }
  return p[b.length];
}
const nearly = (q, w) => { const most = q.length <= 3 ? 0 : q.length <= 6 ? 1 : 2; return Math.abs(q.length - w.length) <= most && slips(q, w) <= most; };
// best kind of match that finds anything: spelt right, then small slips, then a name that is only part of what was said ("Boots the chemist")
function findDoors(text, list) {
  const Q = wordsOf(text), q1 = Q.join(""); if (!Q.length) return [];
  const N = list.map(f => { const w = wordsOf(f.properties.name); return { f, w, one: w.join("") }; });
  const right = (q, w) => q.length === 1 ? w === q : w.startsWith(q) || q.length > 2 && w.includes(q);
  for (const ok of [n => Q.every(q => n.w.some(w => right(q, w))) || q1.length > 3 && (n.one.startsWith(q1) || Q.length > 1 && n.one.includes(q1)),
                    n => Q.every(q => n.w.some(w => right(q, w) || nearly(q, w))) || nearly(q1, n.one),
                    n => n.w.every(w => Q.some(q => q === w || nearly(q, w)))]) { const hit = N.filter(ok); if (hit.length) return hit.map(n => n.f); }
  return [];
}
function clearFound() { FIND.gen++; setText($("findMsg"), ""); setText($("findCount"), ""); setText($("findNote"), ""); $("findList").textContent = ""; $("findList").hidden = true; }
function findFail(words) { setText($("findMsg"), words); $("findBox").focus(); tellVO(words, 800); }      // stay in the box; speak once VoiceOver has read the box
async function search() {
  clearFound(); const gen = FIND.gen, box = $("findBox"), text = box.value, keys = townKeys(), town = AREAS[keys[0]].name;
  const mine = features.filter(f => f.properties.own), key = nameKey(text), said = key ? mine.filter(f => nameKey(f.properties.name).includes(key)) : [];      // also finds names not in our alphabet
  if (!wordsOf(text).length && !said.length) return findFail("Type or say the name of a shop or place first.");
  if (!doorsLoaded) return findFail("Still loading the doors. Try again in a moment.");
  if (keys.some(k => DOORS_FAILED.has(k)) && !said.length) return findFail(`Could not load the doors for ${town}. Check your connection, then reload the page.`);
  let hit = findDoors(text, features.filter(f => f.properties.own ? wordsOf(f.properties.name).length : keys.includes(DOOR_AREA[f.properties.id])));
  hit = hit.concat(said.filter(f => !hit.includes(f)));
  if (!hit.length) return findFail(`No doors found in ${town} for ${text.trim()}. Check the spelling, or try a shorter name.`);
  box.blur(); await compassSettled(); if (gen !== FIND.gen) return;
  const me = myLL(), byName = (a, b) => a.properties.name.localeCompare(b.properties.name);
  hit = me ? hit.map(f => ({ f, d: distOf(me, f) })).sort((a, b) => a.d - b.d).map(x => x.f) : hit.sort(byName);
  hit.forEach(f => $("findList").appendChild(doorItem(f, me || !f.properties.street ? doorLabel(f) : `${f.properties.name}, ${f.properties.street}`)));      // no position: the street tells two branches apart
  $("findList").hidden = false; setText($("findNote"), me ? "" : "No distances, because your location isn't known yet."); setText($("findCount"), `${doorCount(hit.length)} found`);
  setTimeout(() => { if (gen === FIND.gen && findOpen() && !$("mapScreen").inert && !$("card").classList.contains("open")) $("findCount").focus(); }, 350);      // the keyboard closes first. Landing on the heading is what says the result, once
}
// ---- the magnifying glass opens the doors page over the map. VoiceOver is moved first, and only then is the map behind it switched off
const findOpen = () => $("doors").classList.contains("open");
$("btnSearch").onclick = async () => {
  setText($("ownMsg"), ""); $("doors").classList.add("open"); $("doors").scrollTop = 0; $("findTitle").focus({ preventScroll: true });
  setTimeout(() => { if (findOpen()) $("mapWrap").inert = true; }, 400);
  if (NEAR.busy) return; NEAR.busy = true;                          // a new list each time the page is opened; after that, only on Refresh
  NEAR.list = null; $("nearList").textContent = ""; $("nearList").hidden = $("btnMore").hidden = true; setText($("nearMsg"), myLL() ? "Listing the doors near you." : nearWords());
  try { await compassSettled(); } finally { NEAR.busy = false; }
  refreshPins(); if (findOpen() && !$("doors").contains(document.activeElement) && !$("card").classList.contains("open") && !$("mapScreen").inert && !ownOpen()) $("findTitle").focus({ preventScroll: true });      // the iPhone's motion question may have taken VoiceOver away
};
function findHide() { $("mapWrap").inert = false; $("doors").classList.remove("open"); }
function findClose() { closeCard(); $("mapWrap").inert = false; $("btnSearch").focus({ preventScroll: true }); findHide(); }
$("findBack").onclick = $("findBack2").onclick = findClose;
document.addEventListener("keydown", e => { if (e.key === "Escape" && findOpen() && !ownOpen() && !$("mapScreen").inert) findClose(); });

// ================================================================ your own doors (device-32)
// Added by standing at the door while the phone's own GPS readings are averaged. Kept in this browser's storage on this phone, and sent nowhere.
const OWN_KEY = "waychain-own-doors-v1", OWN_TOLD = "waychain-own-told", ADD = { gen: 0, on: false, fixes: [], tries: 0, cancel: null }, GOOD_M = 20, WORST_M = 100, MEASURE_MS = 15000;
const ownOpen = () => $("own").classList.contains("open"), ownNap = ms => new Promise(ok => setTimeout(ok, ms));
const nameKey = s => s.normalize("NFKC").toLowerCase().replace(/['\u2018\u2019`]/g, "").replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim();
const nameTidy = s => s.replace(/\s+/g, " ").trim().replace(/[.,]+$/, "").trim();      // dictation likes to end with a full stop
function ownRead() { const raw = localStorage.getItem(OWN_KEY); if (!raw) return []; try { const a = JSON.parse(raw); return a.filter(d => d && d.id && d.name && isFinite(d.lat) && isFinite(d.lon)); } catch (e) { try { localStorage.setItem(OWN_KEY + "-damaged", raw); } catch (e2) {} return []; } }
function ownWrite(list) { try { localStorage.setItem(OWN_KEY, JSON.stringify(list)); } catch (e) { return false; } ownSync(); return true; }
// make the map and lists match what is stored. Doors keep their place in a list that is already on the page
function ownSync() {
  const list = ownRead(), have = new Map(features.filter(f => f.properties.own).map(f => [f.properties.id, f])), me = myLL(); list.forEach(d => OWN_NAMES.add(d.name));
  if (doorsLoaded) {
    list.forEach(d => { const f = have.get(d.id); have.delete(d.id);
      if (!f) { const n = { type: "Feature", properties: { id: d.id, name: d.name, own: true }, geometry: { type: "Point", coordinates: [d.lon, d.lat] } }; features.push(n); drawPin(n); return; }
      const was = JSON.stringify([f.properties.name, f.geometry.coordinates]); f.properties.name = d.name; f.geometry.coordinates = [d.lon, d.lat]; pins[d.id].m.setLngLat([d.lon, d.lat]);
      if (was !== JSON.stringify([d.name, [d.lon, d.lat]])) { if (NEAR.list) NEAR.list.forEach(x => { if (x.f === f) x.label = doorLabel(f); }); ownButtons(d.id).forEach(b => { b.textContent = doorLabel(f); }); } });
    have.forEach((f, id) => { if (sel === f) closeCard(); features.splice(features.indexOf(f), 1); pins[id].m.remove(); delete pins[id];      // deleted
      if (NEAR.list) { const k = NEAR.list.findIndex(x => x.f === f); if (k >= 0) { NEAR.list.splice(k, 1); if (k < NEAR.shown) NEAR.shown--; } }
      ownButtons(id).forEach(b => b.parentElement.remove()); if (NEAR.list) { setText($("nearMsg"), nearWords()); $("nearList").hidden = !NEAR.shown; $("btnMore").hidden = NEAR.shown >= NEAR.list.length; }
      const n = $("findList").children.length; if (!$("findList").hidden) { if (n) setText($("findCount"), `${doorCount(n)} found`); else clearFound(); } });
  }
  const L = $("ownList"); L.textContent = ""; L.hidden = !list.length; $("ownNone").hidden = !!list.length;
  list.sort((a, b) => a.name.localeCompare(b.name)).forEach(d => { const li = document.createElement("li"), t = document.createElement("h3"), row = document.createElement("div"); t.textContent = d.name; row.className = "row";
    row.append(ownBtn("Rename " + d.name, e => ownRename(d.id, e.currentTarget)), ownBtn("Update position of " + d.name, e => ownMeasure(d.id, e.currentTarget)), ownBtn("Delete " + d.name, e => ownDelete(d.id, e.currentTarget))); li.append(t, row); L.appendChild(li); });
}
const ownButtons = id => [...document.querySelectorAll("#nearList button, #findList button")].filter(b => b.dataset.own === id);
function ownBtn(label, fn, main) { const b = document.createElement("button"); b.type = "button"; b.textContent = label; if (main) b.className = "main"; b.onclick = fn; return b; }
function ownP(text) { const p = document.createElement("p"); p.textContent = text; return p; }
function ownRow(...b) { const r = document.createElement("div"); r.className = "row"; r.append(...b); return r; }
// one step of the page. The new step is added and VoiceOver moved to it before the old step is taken away
function ownStep(title, parts, focusOn) {
  const box = $("own"), old = [...box.children], d = document.createElement("div"), t = document.createElement("h1"); t.textContent = title; t.tabIndex = -1; d.append(t, ...parts); box.append(d);
  if (!ownOpen()) { box.classList.add("open"); setTimeout(() => { if (ownOpen()) $("mapWrap").inert = $("doors").inert = true; }, 400); }
  tellVO.n = (tellVO.n || 0) + 1; $("gLive").textContent = "";      // an earlier message must not be left behind
  (focusOn || t).focus({ preventScroll: true }); old.forEach(x => x.remove()); box.scrollTop = 0;
}
function ownClose(to, words) {      // back to the page underneath, on the thing given
  ADD.gen++; ADD.on = S.adding = false; ADD.fixes = []; ADD.cancel = null; $("doors").inert = false; $("mapWrap").inert = findOpen(); if (!to || !to.isConnected) to = findOpen() ? $("ownMsg").hidden ? $("findTitle") : $("ownMsg") : $("btnAdd");
  to.focus(); $("own").classList.remove("open"); $("own").textContent = ""; if (words) tellVO(words, 800);
}
$("btnAdd").onclick = e => { ADD.tries = 0; ownMeasure(null, e.currentTarget); };
document.addEventListener("keydown", e => { if (e.key === "Escape" && ownOpen() && ADD.cancel) ADD.cancel(); });
// ---- measuring: every reading the phone's GPS gives for about 15 seconds. Waysono's own estimate of where you are is not used
function ownFix(p) {
  if (!ADD.on) return; const c = p.coords, t = p.timestamp; if (t > 1.5e12 && t < ADD.t0 - 3000) return;      // a reading from before you stood here
  if (!isFinite(c.accuracy) || ADD.fixes.some(f => f.t === t && f.lat === c.latitude && f.lon === c.longitude)) return;
  ADD.fixes.push({ t, lat: c.latitude, lon: c.longitude, acc: c.accuracy });
}
function ownAverage(F) {      // good readings only, if there are any; one far from the rest is left out; the more exact ones count for more
  const good = F.filter(f => f.acc <= GOOD_M), U = good.length ? good : F.filter(f => f.acc <= WORST_M); if (!U.length) return null;
  const mid = (A, k) => { const v = A.map(f => f[k]).sort((a, b) => a - b); return v[v.length >> 1]; }, m = { lat: mid(U, "lat"), lon: mid(U, "lon") };
  let K = U.filter(f => llDist(m, f.lat, f.lon) <= Math.max(15, 2 * mid(U, "acc"))); if (!K.length) K = U;
  let w = 0, lat = 0, lon = 0; K.forEach(f => { const q = 1 / Math.max(3, f.acc) ** 2; w += q; lat += q * f.lat; lon += q * f.lon; }); lat /= w; lon /= w;
  // GPS errors last for minutes, so averaging does not make the claim any better than one reading's; readings that disagree make it worse
  const acc = Math.max(mid(K, "acc"), Math.sqrt(K.reduce((s, f) => s + llDist({ lat, lon }, f.lat, f.lon) ** 2, 0) / K.length));
  return { lat, lon, acc, n: K.length, poor: acc > GOOD_M };
}
const ownMetres = m => { const n = Math.max(1, Math.ceil(m - 0.05)); return `${n.toLocaleString("en-GB")} metre${n === 1 ? "" : "s"}`; };
const ownById = id => ownRead().find(d => d.id === id);
async function ownMeasure(id, back) {
  const gen = ++ADD.gen, door = id && ownById(id); if (id && !door) { ownSync(); return; }
  ADD.back = back = back || ADD.back; ADD.on = false; ADD.fixes = []; S.adding = true;
  const stop = () => ownClose(back, door ? `Cancelled. ${door.name} has not changed.` : "Cancelled. Nothing was saved."); ADD.cancel = stop;
  const wrong = (title, text) => { if (gen !== ADD.gen) return; ADD.gen++; ADD.on = false; clearInterval(ADD.timer); ownStep(title, [ownP(text), ownRow(ownBtn("Try again", () => { ADD.tries++; ownMeasure(id); }, true), ownBtn("Cancel", stop))]); };
  const blocked = () => { locState("blocked"); wrong(door ? "Location is off, so this door can't be measured." : "Location is off, so a door can't be added.", locWords().replace(/^Location is off[^.]*\. /, "")); };
  if (S.starting && !S.started) { await Promise.race([S.starting, ownNap(150)]); if (gen !== ADD.gen) return;      // the iPhone's motion question comes first
    if (!S.started) { ownStep(door ? `Update position of ${door.name}` : "Add a door", [ownP("Getting ready."), ownRow(ownBtn("Cancel", stop))]); await Promise.race([S.starting, ownNap(15000)]); if (gen !== ADD.gen) return; } }
  if (!("geolocation" in navigator)) return blocked();
  if (LOC.state === "blocked" && ADD.tries > 1) { persist(); location.reload(); return; }      // Safari may need this before it will ask again
  const bar = document.createElement("div"); bar.className = "bar"; bar.setAttribute("aria-hidden", "true"); bar.append(document.createElement("span"));
  ownStep("Started. Stand still at the door for about 15 seconds.", [bar, ownP(door ? `Measuring the new position of ${door.name}.` : "Waysono is measuring where you are standing."), ownRow(ownBtn("Cancel", stop))]);
  ADD.t0 = Date.now(); ADD.on = true; ADD.left = false; askAgain("adding a door");
  const ask = () => { if (gen !== ADD.gen) return; navigator.geolocation.getCurrentPosition(p => { if (gen !== ADD.gen) return; ownFix(p); setTimeout(ask, 1000); }, e => { if (gen !== ADD.gen) return; if (e.code === 1) blocked(); else setTimeout(ask, 1000); }, { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 }); };
  ask(); clearInterval(ADD.timer); const timer = ADD.timer = setInterval(() => {
    if (gen !== ADD.gen) { clearInterval(timer); return; } if (document.hidden) { ADD.left = true; return; }
    if (ADD.left) return wrong("Stopped, because you left the page.", "Nothing was saved. Stand at the door and try again.");
    const t = Date.now() - ADD.t0; if (t < MEASURE_MS || ADD.fixes.length < 3 && t < 2 * MEASURE_MS) return;
    const F = ADD.fixes, r = ownAverage(F);
    if (!F.length) return wrong("Finished, but no GPS reading arrived.", LOC.state === "ok" ? "Try again in a moment. It works best outdoors, away from tall buildings." : locWords());
    if (!r) return wrong(`Finished, but GPS is too poor here to save a door. It is only accurate to about ${ownMetres(Math.min(...F.map(f => f.acc)))}.`, "Wait a minute and try again. If it stays this poor, check that Precise Location is turned on for Safari Websites, in your phone's location settings.");
    clearInterval(timer); ADD.gen++; ADD.on = false;
    ownStep(r.poor ? `Finished, but GPS is poor here. Only accurate to about ${ownMetres(r.acc)}.` : `Finished. Accurate to about ${ownMetres(r.acc)}.`,
      [...(r.poor ? [ownP("If you save this, Waysono could guide you to the wrong place. Waiting a minute and trying again may help.")] : []), ...(door ? [ownP(`${door.name} keeps its old position unless you press Save.`)] : []),
       ownRow(ownBtn("Save", () => door ? ownMoved(id, r, back) : ownName("Name this door", "Name for this door", "", "Save door", stop, name => ownAdd(name, r)), true), ownBtn("Try again", () => ownMeasure(id)), ownBtn("Cancel", stop))]);
  }, 200);
}
// ---- the name: typed or dictated. Nothing is saved without one, or with one already used
const SAVE_FAILED = "Could not save. This website's storage on your phone may be full or turned off.";
function ownName(title, label, value, saveWords, stop, done, exceptId) {
  const form = document.createElement("form"), l = document.createElement("label"), box = document.createElement("input"), msg = ownP(""), ok = ownBtn(saveWords, null, true); msg.hidden = true; ok.type = "submit";
  l.htmlFor = box.id = "ownBox"; l.textContent = label; box.type = "text"; box.maxLength = 60; box.autocomplete = "off"; box.enterKeyHint = "done"; box.setAttribute("autocapitalize", "words"); box.value = value; form.noValidate = true; ADD.cancel = stop;
  const fail = words => { setText(msg, words); box.focus(); tellVO(words, 800); };
  form.onsubmit = e => { e.preventDefault(); const name = nameTidy(box.value), k = nameKey(name); setText(msg, "");
    if (!k) return fail("Type or say a name for this door first."); const same = ownRead().find(d => d.id !== exceptId && nameKey(d.name) === k); if (same) return fail(`You already have a door called ${same.name}. Choose a different name.`);
    if (!done(name)) fail(SAVE_FAILED); };
  form.append(l, box, msg, ownRow(ok, ownBtn("Cancel", stop))); ownStep(title, [form], box); if (value) box.select();
}
const ownRound = v => +v.toFixed(7);
// exports leave out what was recorded near a door. The circle's middle is moved a random way, so the gap doesn't point to the door
function ownMask(r) { const a = Math.random() * 2 * Math.PI, m = Math.sqrt(Math.random()) * 60; return [+(r.lat + m * Math.cos(a) / 110540).toFixed(5), +(r.lon + m * Math.sin(a) / (111320 * Math.cos(rad(r.lat)))).toFixed(5)]; }
function ownAdd(name, r) {
  const now = new Date().toISOString(); if (!ownWrite(ownRead().concat({ id: "own-" + Date.now(), name, lat: ownRound(r.lat), lon: ownRound(r.lon), acc: +r.acc.toFixed(1), readings: r.n, saved: now, mask: ownMask(r) }))) return false;
  let told = true; try { told = !!localStorage.getItem(OWN_TOLD); localStorage.setItem(OWN_TOLD, "1"); } catch (e) {}
  try { if (navigator.storage && navigator.storage.persist && !/Firefox/.test(navigator.userAgent)) navigator.storage.persist().catch(() => {}); } catch (e) {}      // asks the browser not to clear it when space runs short
  const back = () => ownClose($("btnAdd")); ownStep(`Saved: ${name}`, [...(told ? [] : [ownP("Your doors are stored only on this phone. They could be lost if you clear Safari's data.")]), ownRow(ownBtn("Back to map", back, true))]); ADD.cancel = back; return true;
}
function ownDone(words) { setText($("ownMsg"), words); ownClose($("ownMsg")); }      // back on the doors page: landing on the message says it, once
async function ownMoved(id, r) {
  const list = ownRead(), d = list.find(x => x.id === id); if (!d) return ownClose(null); await ownForget(d);
  Object.assign(d, { lat: ownRound(r.lat), lon: ownRound(r.lon), acc: +r.acc.toFixed(1), readings: r.n, updated: new Date().toISOString(), mask: ownMask(r) });
  if (ownWrite(list)) ownDone(`Position updated: ${d.name}. Accurate to about ${ownMetres(r.acc)}.`); else ownStep(SAVE_FAILED, [ownP(`${d.name} keeps its old position.`), ownRow(ownBtn("Close", () => ownClose(null)))]);
}
function ownRename(id, back) { const d = ownById(id); if (!d) return ownSync(); const stop = () => ownClose(back, `Cancelled. ${d.name} has not changed.`);
  ownName(`Rename ${d.name}`, `New name for ${d.name}`, d.name, "Save name", stop, name => { const list = ownRead(), x = list.find(y => y.id === id); if (!x) return false; x.name = name; if (!ownWrite(list)) return false; ownDone(`Renamed: ${d.name} is now ${name}.`); return true; }, id); }
function ownDelete(id, back) { const d = ownById(id); if (!d) return ownSync(); const walks = OWN_WALKS.filter(w => w.door ? w.door.id === id : (w.at_door || []).some(s => s.door_id === id)); ADD.cancel = () => ownClose(back, `${d.name} was not deleted.`);
  ownStep(`Delete ${d.name}?`, [ownP(`This can't be undone.` + (walks.length ? " Recordings of walks to it on this phone will be deleted too." : "")), ownRow(ownBtn(`Delete ${d.name}`, async () => { await ownForget(d);
    if (!ownWrite(ownRead().filter(x => x.id !== id))) return ownStep(SAVE_FAILED, [ownRow(ownBtn("Close", () => ownClose(null)))]);
    OWN_WALKS = OWN_WALKS.filter(w => !walks.includes(w)); ownStore(s => walks.forEach(w => s.delete(w.id))); ownDone(`Deleted: ${d.name}.`); }), ownBtn(`Keep ${d.name}`, ADD.cancel, true))]); }
// ---- guiding to one works in any town: with the map data of the nearest town we have, or else with an empty map, straight to the door
function ownGuide(f) { const [lon, lat] = f.geometry.coordinates, k = Object.keys(AREAS).sort((a, b) => areaDist(a, lat, lon) - areaDist(b, lat, lon))[0]; if (areaDist(k, lat, lon) < 15000) return loadGuide(k);
  const la = Math.round(lat * 10) / 10, lo = Math.round(lon * 10) / 10; if (GUIDE_AREA === "elsewhere" && O.lat === la && O.lon === lo) return Promise.resolve();      // rounded, so the recordings don't give the door away
  guideLoading = null; if (GD) { PF.P = null; logEv("area_switch", "elsewhere"); }
  GD = { origin: { lat: la, lon: lo, kx: 111320 * Math.cos(rad(la)), ky: 110540 }, buildings: [], streets: [], junctions: [], landmarks: [], doors: {} }; O = GD.origin; grid = new Map(); segGrid = null; CORNERS = null; NW = null; GUIDE_AREA = "elsewhere";
  if (S.gps && Date.now() - S.gps.t < 120000) PF.gps(S.gps); return Promise.resolve(); }
// ---- exports. Without the tick in Settings: no own doors, no walks to them, and nothing recorded near them
function ownSpans(log, masks) {      // the times when GPS was near one of the user's own doors, out to the readings on either side
  const g = log && log.gps || [], out = [], near = p => masks.some(m => llDist({ lat: p[1], lon: p[2] }, m[0], m[1]) < 120 + Math.min(p[3] || 0, 50));
  g.forEach((p, i) => { if (!near(p)) return; const a = i ? g[i - 1][0] : 0, b = i + 1 < g.length ? g[i + 1][0] : 9e15, z = out[out.length - 1]; if (z && a <= z[1]) z[1] = b; else out.push([a, b]); }); return out;
}
const ownLogs = s => [s.free, ...(s.attempts || []).map(a => a.log), s.live_attempt && s.live_attempt.log].filter(Boolean);
async function ownForget(d) {      // before a door is moved or deleted: remember when recordings were made near it, not where it was
  await idbReady; const m = d.mask || [d.lat, d.lon]; ALL.forEach(s => { if (ownTimes(s, [m])) idbPut(s); }); OWN_LEFT.push(m); }      // you may still be standing there: persist() goes on marking the time until the page is closed
function ownTimes(s, masks) { let n = 0; const now = Date.now(); s.private_times = s.private_times || []; ownLogs(s).forEach(L => ownSpans(L, masks).forEach(([a, b]) => { n++; b = Math.min(b, now); const old = s.private_times.find(q => q[0] === a); if (old) old[1] = Math.max(old[1], b); else s.private_times.push([a, b]); }));
  if (!s.private_times.length) delete s.private_times; return n; }
function ownStrip(s, masks) {
  if (!masks.length && !s.private_times) return s; const cut = log => { if (!log) return log; const T = ownSpans(log, masks).concat(s.private_times || []); if (!T.length) return log; const o = {};
    Object.keys(log).forEach(k => { o[k] = Array.isArray(log[k]) ? log[k].filter(v => { const t = Array.isArray(v) ? v[0] : v; return !T.some(q => t > q[0] && t < q[1]); }) : log[k]; }); return o; };
  const att = a => { const o = Object.assign({}, a, { log: cut(a.log) }), g = a.start && a.start.gps, t = Date.parse(a.started); if (g && (ownSpans({ gps: [[t, g.lat, g.lon, g.acc]] }, masks).length || (s.private_times || []).some(q => t > q[0] && t < q[1]))) o.start = Object.assign({}, a.start, { gps: null, est: null }); return o; };
  const o = Object.assign({}, s, { free: cut(s.free), attempts: (s.attempts || []).map(att) }); if (s.live_attempt) o.live_attempt = att(s.live_attempt); delete o.private_times; return o;
}
const ownAny = () => ownRead().length || OWN_WALKS.length || ALL.some(s => s.private_times);
window.addEventListener("storage", e => { if (e.key === OWN_KEY && !ownOpen()) ownSync(); });      // changed in another tab
$("findForm").onsubmit = e => { e.preventDefault(); search(); };
$("btnClear").onclick = () => { clearFound(); $("findBox").value = ""; $("findBox").focus(); tellVO("Search cleared.", 800); };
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
// a ring round the map button you pressed. On "Where am I?" it stays until the voice starts
let ringT = 0, ringB = null, ringAt = 0;
function ringOff() { clearTimeout(ringT); if (ringB) ringB.classList.remove("tapped", "wait"); ringB = null; }
function ringSoon() { clearTimeout(ringT); ringT = setTimeout(ringOff, Math.max(0, 500 - (Date.now() - ringAt))); }      // at least half a second, or it only flashes
function ringOn(b, wait) { ringOff(); ringB = b; ringAt = Date.now(); b.classList.add("tapped"); if (wait) b.classList.add("wait"); ringT = setTimeout(ringOff, wait ? 25000 : 700); }
document.querySelectorAll("#mapBtns button, #btnInstr, #btnSettings").forEach(b => b.addEventListener("click", () => { const w = b.id === "btnWhere"; if (!w) whereStop(); ringOn(b, w); }, true));
// "Where am I?": spoken by the app's own voice, the same words as on the Waysono page.
// Starting the sound engine while speech plays cuts the speech off on iPhone. So: stop the old answer at once, start the sound only if it has stopped, then leave a gap before speaking
let btnWhereN = 0, leaving = null, whereU = null, whereCut = 0;
function whereStop() { btnWhereN++; if (whereU && UTTS.includes(whereU)) { SAY_GEN++; whereCut = Date.now(); speakUntil = whereCut + 300; try { speechSynthesis.cancel(); } catch (e) {} } whereU = null; }
const soundAsleep = () => !silentEl || silentEl.paused || !AC || AC.state !== "running" || audioFrozen();
$("btnWhere").onclick = async () => { whereStop(); const n = btnWhereN;
  if (!S.starting || Date.now() - (S.unlockT || 0) > 1000 && soundAsleep()) startSensors();
  if (!whereAmI()) askAgain("where am i"); await compassSettled(); for (let i = 0; i < 10 && S.heading == null; i++) await ownNap(100); const k = areaHere(); if (k) await loadGuide(k).catch(() => {});
  const t0 = Date.now(), app = prefs.speech !== "voiceover" && "speechSynthesis" in window;
  while (app && n === btnWhereN && (Date.now() < Math.max((S.unlockT || 0) + 400, whereCut + 150) || (speechSynthesis.speaking || speechSynthesis.pending) && Date.now() - t0 < 800)) await ownNap(30);
  if (n !== btnWhereN) return; if ($("devScreen").classList.contains("on")) { ringOff(); return; }
  const words = whereWords2(); say(words); if (!app) { ringSoon(); return; }
  speakUntil += words.length * 40;      // a long answer: a slow voice must not be taken for one that never ended
  const u = whereU = UTTS[UTTS.length - 1], on = u.onstart, end = u.onend; clearTimeout(ringT); ringT = setTimeout(ringOff, 6000);
  const done = () => { if (whereU === u) ringSoon(); }; u.onstart = e => { done(); on(e); }; u.onend = u.onerror = e => { done(); end(e); }; };
function afterGuide() { const t0 = Date.now(), least = prefs.speech === "voiceover" ? 2500 : 300; clearInterval(leaving);
  leaving = setInterval(() => { const t = Date.now() - t0; if (t < least || SPEAKING && t < 6000) return; clearInterval(leaving); leaving = null; clearInterval(voWait); voWait = null;
    if ($("devScreen").classList.contains("on") && !G.active && !pendingStart) showMap(); }, 100); }
let selViaSR = false, selBtn = null;      // chosen from a list (search or nearby), and its button
function guideLabel() { if (sel) $("cGuide").setAttribute("aria-label", `Guide to ${sel.properties.name}` + (pinMeta(sel) ? `, ${pinMeta(sel)}` : "") + ". Double-tap to start."); }
function openCard(f, viaSR) {
  sel = f; selViaSR = !!viaSR; selBtn = viaSR || null; $("cName").textContent = f.properties.name; $("cMeta").textContent = pinMeta(f) || locShort(); guideLabel();
  Object.values(pins).forEach(q => q.el.classList.toggle("sel", q.f === f));
  $("card").classList.add("open");
  // VoiceOver lands on the Guide button and reads the door's name and distance: the next double-tap starts guiding
  setTimeout(() => $("cGuide").focus(), viaSR ? 350 : 50);
}
function closeCard() { $("card").classList.remove("open"); sel = null; Object.values(pins).forEach(q => q.el.classList.remove("sel")); }
// closing the pop-up puts VoiceOver back on the door you had chosen
$("cClose").onclick = () => { const b = selBtn; closeCard(); if (b && b.isConnected) setTimeout(() => b.focus(), 50); };
map.on("click", closeCard);
// VoiceOver: guiding starts after a moment, so the app doesn't talk over VoiceOver reading the page's title (or at the first press)
let pendingStart = null;
function beginNow() { if (!pendingStart) return; const f = pendingStart; pendingStart = null; clearTimeout(f.h); f.go(); }
$("cGuide").onclick = () => {
  startSensors();                                         // must be first in the tap (iPhone permission pop-up)
  if (!sel) return; const f = sel, vo = selViaSR || prefs.speech === "voiceover";
  const area = Object.keys(AREAS).find(k => DOOR_AREA[f.properties.id] === k) || AREA;
  (f.properties.own ? ownGuide(f) : loadGuide(area)).then(() => {
    const d = doorsList().find(x => x.id === f.properties.id); if (!d) { toast("No guidance data for this door"); return; }
    DEV.state = "guiding"; showDevice();
    if (!vo) { startGuide(d); return; }
    pendingStart = { go: () => startGuide(d), name: d.name }; pendingStart.h = setTimeout(beginNow, 1500); voDraw();
  }).catch(() => toast("Could not load the map data. Check your connection and try again."));
};

// ---- settings and export
function sessStat() { const a = loadAll(); const n = a.sessions.reduce((s, x) => s + x.attempts.length, 0), m = a.sessions.reduce((s, x) => s + x.at_door.length, 0);
  $("sStat").textContent = `Version: ${BUILD}. On this phone: ${a.sessions.length} sessions, ${n} guided walks, ${m} "at the door" confirmations. About ${Math.round(JSON.stringify(a).length / 1024)} KB.`; }
function speechLabel() { $("sSpeech").textContent = prefs.speech === "voiceover" ? "Spoken by: VoiceOver (tap to use the app's own voice)" : "Spoken by: the app's own voice (tap if you use VoiceOver)"; }
$("btnSettings").onclick = () => { persist(); $("sOwn").checked = false; $("sOwnRow").hidden = !ownAny(); sessStat(); speechLabel(); $("settings").classList.add("open"); setTimeout(() => $("sClose").focus(), 50); };
$("sClose").onclick = () => { $("settings").classList.remove("open"); $("btnSettings").focus(); };
// Instructions page: opens over the map, focus goes to its heading, and back to the link on closing
function openInstr() { closeCard(); $("mapScreen").setAttribute("aria-hidden", "true"); $("mapScreen").inert = true; $("instr").classList.add("open"); $("instr").scrollTop = 0; setTimeout(() => $("instrTitle").focus({ preventScroll: true }), 50); }
function closeInstr() { $("instr").classList.remove("open"); $("mapScreen").removeAttribute("aria-hidden"); $("mapScreen").inert = false; setTimeout(() => $("btnInstr").focus({ preventScroll: true }), 50); }
$("btnInstr").onclick = e => { e.preventDefault(); openInstr(); }; $("instrTop").onclick = $("instrEnd").onclick = closeInstr;
document.addEventListener("keydown", e => { if (e.key === "Escape" && $("instr").classList.contains("open")) closeInstr(); });
$("dMapBtn").onclick = () => { if (G.active || DEV.state === "pick") return; clickSnd(); showMap(); };
$("sSpeech").onclick = () => { prefs.speech = prefs.speech === "voiceover" ? "app" : "voiceover"; savePrefs(); speechLabel(); say("Speech will now come from " + (prefs.speech === "voiceover" ? "VoiceOver." : "the app's own voice.")); };
const exName = () => `waysono-PRIVATE-sessions-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`;
const exText = own => { persist(); const doors = ownRead(), top = { exported_at: new Date().toISOString(), build: BUILD, private: "contains location data - do not publish" };
  if (!ownAny()) return JSON.stringify(Object.assign(top, loadAll()));
  if (own) return JSON.stringify(Object.assign(top, loadAll(), { own_doors: doors, own_door_walks: OWN_WALKS }));
  return JSON.stringify(Object.assign(top, { own_doors: "left out", sessions: ALL.map(s => ownStrip(s, doors.map(d => d.mask || [d.lat, d.lon]))) })); };
function download(text) { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: "application/json" })); a.download = exName(); document.body.appendChild(a); a.click(); setTimeout(() => a.remove(), 1000); }
$("sExport").onclick = () => exportNow($("sOwn").checked && !$("sOwnRow").hidden); $("dExport").onclick = () => exportNow(false);      // the box counts for this page of Settings only
async function exportNow(own) {
  const text = exText(own), file = new File([text], exName(), { type: "application/json" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: "Waysono sessions" }); } catch (e) {} } else download(text);
}
$("sClear").onclick = () => { if (!confirm("Delete all recorded sessions on this phone? Export them first. This cannot be undone." + (ownRead().length ? " Your own doors are kept." : ""))) return;
  OWN_WALKS = []; ownStore(s => s.clear());
  ALL = []; if (DB) DB.transaction("sessions", "readwrite").objectStore("sessions").clear(); SES = null; newSession(); sessStat(); };

// Export button on the device: shown once guiding has stopped and something was recorded
function exportBtnState() { const has = SES && ((SES.attempts || []).length || (SES.at_door || []).length);
  $("dExport").hidden = !(has && !G.active && DEV.state !== "pick" && !leaving); }
setInterval(exportBtnState, 500);
// Guidance data follows where you are: the first GPS fix loads the other area's data if you are clearly there.
// Moving the map changes nothing (both areas' doors are always on it).
function areaDist(k, lat, lon) { return Math.hypot((lat - AREAS[k].lat) * 110540, (lon - AREAS[k].lon) * 111320 * Math.cos(lat * Math.PI / 180)); }
function areaHere() { if (!S.gps) return null; const d = k => areaDist(k, S.gps.lat, S.gps.lon), k = Object.keys(AREAS).sort((a, b) => d(a) - d(b))[0]; return d(k) < 15000 ? k : null; }
let areaChecked = false;
setInterval(() => { if (areaChecked || !S.gps || G.active || pendingStart) return; areaChecked = true;
  const k = areaHere(); if (k) loadGuide(k).catch(() => { areaChecked = false; }); }, 5000);

// ---- load data: the doors of every area
const DOOR_AREA = {}, DOORS_FAILED = new Set(); let doorsLoaded = false;
Promise.all(Object.keys(AREAS).map(k => getJson(AREAS[k].doors).then(fc =>
  fc.features.filter(f => (f.properties.version || "v2") === "v2").map(f => { DOOR_AREA[f.properties.id] = k; return f; })).catch(() => { DOORS_FAILED.add(k); return []; })))
  .then(lists => { features = [].concat(...lists); doorsLoaded = true; if (!features.length) toast("Could not load the door estimates"); drawPins(); ownSync(); });
ownSync();

window.Waychain = { PF, S, G: () => G, DEV, pitchFor, tickGap, get SPEAKING() { return SPEAKING; }, doorsList, nearest, findDoors, startGuide, onStep, onGps, ll2xy, xy2ll, prefs, idbReady, loadAll, persist,
  strideNow, pullTo, atDoorConfirmed, planRoute, stageGoalFor, inBuilding, cellAt, get NW() { return NW; }, _testStopLoop: () => { clearInterval(loop); loop = null; }, _testAudio: () => AC, map, get GD() { return GD; }, mainClick, mainHold, atDoorStart, CORNER_LOG };
})();
