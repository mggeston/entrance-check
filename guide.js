/* Waychain guidance test mode.
   Tracks the walker by fusing GPS, step detection (accelerometer), compass/gyro heading and the map
   (a "particle filter": hundreds of guesses of where you are, moved with every step, kept out of buildings,
   nudged by GPS and snapped at corners), then guides to a chosen door with ticks, pitch and speech.
   Everything recorded stays on this phone (localStorage) until you export it. Nothing is sent anywhere. */
"use strict";
(() => {
const $ = id => document.getElementById(id);
const STORE = "waychain-sessions-v1", PREFS = "waychain-prefs-v1";
const prefs = Object.assign({ stride: 0.70, stride_calibrated: false, detector_ratio: null }, JSON.parse(localStorage.getItem(PREFS) || "{}"));
const savePrefs = () => localStorage.setItem(PREFS, JSON.stringify(prefs));

// ---------------------------------------------------------------- UI
document.head.insertAdjacentHTML("beforeend", `<style>
#gd { position:fixed; inset:0; z-index:2000; background:#111; color:#fff; display:none; overflow:auto;
      padding:calc(14px + env(safe-area-inset-top)) 14px calc(18px + env(safe-area-inset-bottom)); font-size:18px; }
#gd.open { display:block; }
#gd h1 { font-size:24px; margin:4px 0 10px; } #gd h2 { font-size:20px; margin:14px 0 6px; }
#gd p, #gd li { line-height:1.4; } #gd small { color:#bbb; }
#gd button { display:block; width:100%; min-height:62px; margin:8px 0; font-size:20px; font-weight:600; border-radius:14px;
             border:2px solid #444; background:#222; color:#fff; box-shadow:none; }
#gd button.big { min-height:84px; font-size:22px; } #gd button.go { background:#1a7f37; border-color:#1a7f37; }
#gd button.warn { background:#b06d00; border-color:#b06d00; } #gd button.stop { background:#c4302b; border-color:#c4302b; }
#gd button.sel { outline:4px solid #4da3ff; }
#gd .two { display:flex; gap:8px; } #gd .two button { flex:1; }
#gd input { font-size:22px; width:100%; padding:10px; border-radius:10px; border:2px solid #444; background:#000; color:#fff; }
#gd .stat { background:#1d1d1d; border-radius:12px; padding:10px 12px; margin:6px 0; font-size:16px; }
#gd .huge { font-size:34px; font-weight:700; margin:8px 0; }
#gd .sc { display:none; } #gd .sc.on { display:block; }
#gd .viz { display:flex; gap:8px; margin:6px 0; } #gd .viz svg, #gd .viz canvas { flex:1; min-width:0; aspect-ratio:1; width:50%; border-radius:12px; background:#000; }
</style>`);
document.body.insertAdjacentHTML("beforeend", `
<div id="gd" role="application" aria-label="Waychain guidance test">
 <div class="sc" id="scSetup">
  <h1>Guidance test: setup</h1>
  <ol>
   <li><b>Turn off silent mode</b> (switch on the side not showing orange, or Control Centre on newer iPhones) and turn the volume up.</li>
   <li><b>Keep this page open</b> and in front. If you switch app or lock the phone, tracking stops.</li>
   <li>Hold the phone <b>upright in front of you, top pointing where you walk</b>.</li>
  </ol>
  <button class="big go" id="gStart">Start sensors and sound</button>
  <div class="stat" id="gStatus">Sensors not started.</div>
  <button class="go" id="gCompassBtn" style="display:none">Turn on compass and motion</button>
  <button id="gSpeechMode"></button>
  <button id="gStrideBtn">Measure stride (optional, for testing only)</button>
  <button id="gToChoose" disabled>Choose a door</button>
  <button class="go" id="gExportTop">Export session data (private file)</button>
  <button id="gSessions">My recorded sessions</button>
  <button id="gSensorTest" onclick="location.href='sensors.html'">Sensor test page</button>
  <button id="gClose">Back to the survey map</button>
 </div>
 <div class="sc" id="scStride">
  <h1>Stride calibration</h1>
  <p>Find a straight stretch whose length you know (for example measure 20 m with a tape, or use a known length).
     Type the length, tap Start, walk it normally while counting your steps, then tap Stop at the end.</p>
  <label>Length in metres <input id="gStrDist" type="number" inputmode="decimal" value="20"></label>
  <button class="big go" id="gStrGo">Start</button>
  <div class="huge" id="gStrLive">0 steps detected</div>
  <label>Steps you counted <input id="gStrCount" type="number" inputmode="numeric" placeholder="your count"></label>
  <button id="gStrSave">Save stride</button>
  <button id="gStrBack">Back</button>
 </div>
 <div class="sc" id="scChoose">
  <h1>Doors nearby</h1>
  <div class="stat" id="gWhere"></div>
  <div class="viz"><svg id="gCompass2" viewBox="-100 -100 200 200" aria-hidden="true"></svg><canvas id="gPin2" width="400" height="400" aria-hidden="true"></canvas></div>
  <div class="stat" id="gFaceTxt2"></div>
  <button id="gFacing2">Where am I and which way am I facing?</button>
  <div class="two"><button id="gShopsL2">Shops on my left</button><button id="gShopsR2">Shops on my right</button></div>
  <div id="gDoorList"></div>
  <button id="gMore">More doors</button>
  <button id="gRepeatList">Say the list again</button>
  <button class="warn" id="gAtDoorNow">I'm standing at a shop door now (face it, then tap)</button>
  <button id="gChooseBack">Back</button>
 </div>
 <div class="sc" id="scAtDoorPick">
  <h1>Which door are you at?</h1>
  <p><small>This saves what the phone senses here, and starts tracking from this door.</small></p>
  <div id="gAtDoorList"></div>
  <button id="gAtDoorBack">Back</button>
 </div>
 <div class="sc" id="scGuide">
  <div class="huge" id="gTarget"></div>
  <div class="huge" id="gDist"></div>
  <div class="stat" id="gDir"></div>
  <div class="viz"><svg id="gCompass" viewBox="-100 -100 200 200" aria-hidden="true"></svg><canvas id="gPin" width="400" height="400" aria-hidden="true"></canvas></div>
  <div class="stat" id="gFaceTxt"></div>
  <button id="gFacing">Which way am I facing?</button>
  <button class="big" id="gHint">Repeat hint</button>
  <button class="big warn" id="gAtDoor">I'm at the door (face it, then tap)</button>
  <div class="two"><button id="gShopsL">Shops on my left</button><button id="gShopsR">Shops on my right</button></div>
  <button id="gArrivedManual">I think I've arrived</button>
  <button id="gMute">Ticks on</button>
  <button class="stop" id="gStop">Stop guiding</button>
  <button id="gDebug">Show tracking on map</button>
 </div>
 <div class="sc" id="scResult">
  <h1>For the sighted helper: where is the real door?</h1>
  <p><small>The walker can't see the door, so the person with them fills this in.</small></p>
  <p id="gResFor"></p>
  <h2>1. Result</h2>
  <div id="gOutcome"></div>
  <h2>2. Steps from the real door</h2>
  <div class="two"><button id="gStepMinus" aria-label="One step fewer">−</button><div class="huge" id="gStepN" aria-live="polite" style="flex:1;text-align:center">0</div><button id="gStepPlus" aria-label="One step more">+</button></div>
  <div class="two"><button id="gShort">Short of it</button><button id="gPast">Past it</button><button id="gBeside">At it</button></div>
  <h2>3. How sure are you?</h2>
  <div class="two"><button id="gSure">Sure</button><button id="gRough">Roughly</button><button id="gGuess">Guess</button></div>
  <button class="big go" id="gResSave">Save result</button>
  <button class="warn" id="gResAtDoor">I'm now at the real door (save snapshot)</button>
 </div>
 <div class="sc" id="scSessions">
  <h1>Recorded sessions</h1>
  <p>These contain your location and movements. They stay on this phone until you export them.
     Save or send the file only to your own computer (for example Save to Files, or email it to yourself). Never upload it to GitHub.</p>
  <div class="stat" id="gSessStat"></div>
  <button class="go" id="gExport">Export sessions (Share / Save)</button>
  <button id="gExportDl">Download file</button>
  <button class="stop" id="gClearSess">Delete sessions on this phone…</button>
  <button id="gSessBack">Back</button>
 </div>
</div>`);
document.getElementById("topbar").insertAdjacentHTML("beforeend", `<button id="btnGuide">Guide</button>`);
document.body.insertAdjacentHTML("beforeend", `<div id="gLive" role="status" aria-live="assertive" style="position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden"></div>`);
function speechLabel() { $("gSpeechMode").textContent = prefs.speech === "voiceover" ? "Spoken by: VoiceOver (tap to use the app's own voice)" : "Spoken by: the app's own voice (tap if you use VoiceOver)"; }
const screens = ["scSetup", "scStride", "scChoose", "scAtDoorPick", "scGuide", "scResult", "scSessions"];
function hideBehind(on) { for (const el of document.body.children) { if (el.id === "gd" || el.tagName === "SCRIPT" || el.id === "gLive") continue;
  if (on) { el.setAttribute("aria-hidden", "true"); el.inert = true; } else { el.removeAttribute("aria-hidden"); el.inert = false; } } }
function show(id) { $("gd").classList.add("open"); hideBehind(true); screens.forEach(s => $(s).classList.toggle("on", s === id)); window.scrollTo(0, 0); $("gd").scrollTop = 0; }
$("btnGuide").onclick = () => { show("scSetup"); refreshStatus(); };
$("gClose").onclick = () => { $("gd").classList.remove("open"); hideBehind(false); };

// ---------------------------------------------------------------- geometry
let GD = null, O = null, grid = new Map(), CELL = 25;
fetch("guide_data.json", { cache: "no-cache" }).then(r => r.json()).then(d => {
  GD = d; O = d.origin;
  d.buildings.forEach((ring, i) => {
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    ring.forEach(([x, y]) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); });
    for (let gx = Math.floor(x0 / CELL); gx <= Math.floor(x1 / CELL); gx++) for (let gy = Math.floor(y0 / CELL); gy <= Math.floor(y1 / CELL); gy++) {
      const k = gx + "," + gy; if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i);
    }
  });
});
const ll2xy = (lat, lon) => [(lon - O.lon) * O.kx, (lat - O.lat) * O.ky];
const xy2ll = (x, y) => [O.lat + y / O.ky, O.lon + x / O.kx];
function inPoly(x, y, r) { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [xi, yi] = r[i], [xj, yj] = r[j]; if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) c = !c; } return c; }
function inBuilding(x, y) { const l = grid.get(Math.floor(x / CELL) + "," + Math.floor(y / CELL)); if (!l) return false; for (const i of l) if (inPoly(x, y, GD.buildings[i])) return true; return false; }
const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
const norm180 = a => ((a + 540) % 360) - 180;
const bearing = (x0, y0, x1, y1) => (deg(Math.atan2(x1 - x0, y1 - y0)) + 360) % 360;
function gauss() { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }

// ---------------------------------------------------------------- sensors
const S = { started: false, gps: null, heading: null, headAcc: null, steps: 0, lastStepT: 0, motionOK: false, wake: null };
function refreshStatus() {
  const g = S.gps ? `GPS ±${Math.round(S.gps.acc)} m` : "GPS: waiting";
  const h = !compassLive() && S.startT && Date.now() - S.startT < 5000 ? "Compass: starting…" : compassLive() ? `Compass ${Math.round(S.heading)}°` + (S.headAcc > 0 ? ` (±${Math.round(S.headAcc)}°)` : "")
          : `<b>No-compass mode</b>: direction comes from GPS while you walk, and from the "Shops on my left/right" buttons` + (S.heading != null ? ` (now ${Math.round(S.heading)}°)` : "");
  const m = motionLive() ? `Steps counted: ${S.steps}` : "No step counting: distance comes from GPS speed instead";
  let help = "";
  if (S.started && (!compassLive() || !motionLive())) {
    if (S.perm.orient === "denied" || S.perm.motion === "denied")
      help = `<br><small>Guiding works without the compass. (Optional: the Sensor test page below shows why the phone isn't giving compass readings.)</small>`;
    else if (S.compassWarned && false)
      help = `<br><b>No compass readings.</b> Check Settings → Privacy &amp; Security → Location Services → System Services → Compass Calibration is on, then tap Start again. ` +
             `Permission said: ${S.perm.orient}.`;
  }
  $("gStatus").innerHTML = S.started ? `${g}<br>${h}${S.headAcc > 25 ? " – wave the phone in a figure-of-eight to improve it" : ""}<br>${m}${help}<br>Stride: ${strideNow().toFixed(2)} m (${strideSource()})`
                                     : "Sensors not started.";
  $("gToChoose").disabled = !(S.started && GD);
}
setInterval(() => { if ($("gd").classList.contains("open") && $("scSetup").classList.contains("on")) refreshStatus(); }, 1000);

let AC = null;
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
  try { if (!AC) { AC = new (window.AudioContext || window.webkitAudioContext)(); AC.onstatechange = () => rec("snd", [Date.now(), "audio_state", 0, AC.state]); } AC.resume(); } catch (e) {}
  try { if ("speechSynthesis" in window) { const u = new SpeechSynthesisUtterance(" "); u.volume = 0; speechSynthesis.speak(u); } } catch (e) {}  // unlock speech inside the tap
}
S.perm = { orient: "not asked", motion: "not asked" };
function startSensors() {
  // iPhone only shows the Motion & Orientation pop-up if we ask in the very same instant as the tap,
  // so ask FIRST, before anything else, and without waiting in between.
  const ask = (E, k) => (typeof E !== "undefined" && typeof E.requestPermission === "function")
    ? E.requestPermission().then(r => { S.perm[k] = r; }, err => { S.perm[k] = "error: " + (err && err.message || err); })
    : Promise.resolve(S.perm[k] = "not needed");
  // ONE request only. iOS shows a single "Motion & Orientation" pop-up that covers both; asking for motion at the
  // same moment cancelled the pop-up. Motion is asked afterwards (already granted by then, so no second pop-up).
  const pO = ask(window.DeviceOrientationEvent, "orient");
  unlockAudio();
  return pO.then(() => ask(window.DeviceMotionEvent, "motion")).then(afterPermission, afterPermission);
}
async function afterPermission() {
  logEv("permissions", JSON.stringify(S.perm)); S.startT = S.startT || Date.now();
  if (!S.started) {
    window.addEventListener("devicemotion", onMotion);
    window.addEventListener("deviceorientation", onOrient);
    window.addEventListener("deviceorientationabsolute", onOrientAbs);
    navigator.geolocation.watchPosition(onGps, e => say(e.code === 1 ? "Location permission was refused." : "Location unavailable."), { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
    S.started = true; newSession();
  }
  await keepAwake();
  beep(880, 0.12);
  const sample = () => { try { if (AC && AC.state !== "running") AC.resume(); } catch (e) {} [150, 90, 48, 18, 0].forEach((ang, i) => beep(pitchFor(ang), 0.07, 0.6, 0.25 + i * 0.35, "triangle", "sample_tick")); };
  setTimeout(() => say("Sound check. You should hear ticks next, going from low to high.", true, sample), 200);
  refreshStatus();
}
async function keepAwake() { try { if ("wakeLock" in navigator) { S.wake = await navigator.wakeLock.request("screen"); } } catch (e) {} }
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && S.started) keepAwake(); else if (G.active) logEv("page_hidden", ""); });
$("gStart").onclick = startSensors;
speechLabel(); $("gSpeechMode").onclick = () => { prefs.speech = prefs.speech === "voiceover" ? "app" : "voiceover"; savePrefs(); speechLabel(); say("Speech will now come from " + (prefs.speech === "voiceover" ? "VoiceOver." : "the app's own voice.")); };
$("gCompassBtn").onclick = () => {
  if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === "function")
    DeviceOrientationEvent.requestPermission().then(r => { S.perm.orient = r; logEv("permissions_retry", r); refreshStatus(); }, err => { S.perm.orient = "error " + err; refreshStatus(); });
};
setInterval(() => { const b = $("gCompassBtn"); if (b) b.style.display = S.started && !compassLive() ? "block" : "none"; }, 1000);
// if no compass readings arrive, explain why in plain words
setTimeout(function checkCompass() { if (!S.started) { setTimeout(checkCompass, 2000); return; }
  if (S.heading == null && !S.compassWarned) { setTimeout(() => { if (S.heading == null && !S.compassWarned) { S.compassWarned = true; refreshStatus();
    say("No compass readings, so I'll use no-compass mode. I'll work out your direction from GPS as you walk. You can also tap Shops on my left, or Shops on my right."); } }, 4000); } }, 2000);

function onGps(p) {
  const t = Date.now(), c = p.coords;
  S.gps = { t, lat: c.latitude, lon: c.longitude, acc: c.accuracy, spd: c.speed, hdg: c.heading };
  rec("gps", [t, +c.latitude.toFixed(7), +c.longitude.toFixed(7), Math.round(c.accuracy * 10) / 10, c.speed == null ? null : +c.speed.toFixed(2), c.heading == null ? null : Math.round(c.heading)]);
  if (GD) { gpsMotion(S.gps); PF.gps(S.gps); }
  learnStride(S.gps);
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
  if (t - (S.lastHeadRec || 0) > 200) { S.lastHeadRec = t; rec("hd", [t, Math.round(S.heading), acc == null ? null : Math.round(acc), Math.round(S.headRaw), S.tilt ? S.tilt[0] : null, S.tilt ? S.tilt[1] : null]); }
}
function onOrient(e) { if (e.beta != null) S.tilt = [Math.round(e.beta), Math.round(e.gamma)];
  if (e.webkitCompassHeading != null && e.webkitCompassHeading >= 0) { S.lastOrientT = Date.now(); S.headSrc = "compass"; setHeading(e.webkitCompassHeading, e.webkitCompassAccuracy); } }
const compassLive = () => S.lastOrientT && Date.now() - S.lastOrientT < 3000;
const motionLive = () => S.lastMotionT && Date.now() - S.lastMotionT < 3000;
function onOrientAbs(e) { if (e.alpha != null && e.webkitCompassHeading == null) setHeading((360 - e.alpha) % 360, null); }

// step detector on the size of the acceleration (works in a hand or pocket)
const SD = { g: 9.81, s: 0, up: true, peak: 0, valley: 0, avgPeak: 1.5, last: 0, accBuf: [] };
function onMotion(e) {
  const a = e.accelerationIncludingGravity; if (!a || a.x == null) return;
  S.lastMotionT = Date.now();
  S.motionOK = true;
  const t = Date.now(), m = Math.hypot(a.x, a.y, a.z);
  SD.g += 0.02 * (m - SD.g); SD.s += 0.25 * ((m - SD.g) - SD.s);
  if (t - (SD.lastAccRec || 0) >= 40) { SD.lastAccRec = t; rec("acc", [t, Math.round(SD.s * 100) / 100, Math.round(a.x * 100) / 100, Math.round(a.y * 100) / 100, Math.round(a.z * 100) / 100]); }
  const r = e.rotationRate; if (r && r.alpha != null && t - (SD.lastRotRec || 0) >= 40) { SD.lastRotRec = t; rec("rot", [t, Math.round(r.alpha), Math.round(r.beta), Math.round(r.gamma)]); }
  const hyst = 0.25, thr = Math.max(0.6, 0.45 * SD.avgPeak);
  if (SD.up) {
    if (SD.s > SD.peak) SD.peak = SD.s;
    if (SD.s < SD.peak - hyst) {
      if (SD.peak > thr && t - SD.last > 280) { SD.avgPeak += 0.2 * (SD.peak - SD.avgPeak); SD.last = t; onStep(t); }
      SD.up = false; SD.valley = SD.s;
    }
  } else {
    if (SD.s < SD.valley) SD.valley = SD.s;
    if (SD.s > SD.valley + hyst) { SD.up = true; SD.peak = SD.s; }
  }
}
const stepHeads = [];
// ---- stride, without asking anyone to calibrate:
// 1) start from an average adult stride (0.70 m); 2) adjust by walking pace (quicker steps are usually longer:
// stride ~ 0.36 + 0.19 x steps-per-second, a common published fit); 3) learn the person's own stride from GPS:
// GPS speed is accurate even when GPS position isn't, so speed / steps-per-second = stride, averaged over many
// steady stretches and remembered on this phone. A manual calibration, if someone does one, overrides all three.
const stepTimes = [];
function cadence() {
  const now = Date.now(), r = stepTimes.filter(t => now - t < 6000);
  if (r.length < 5 || now - r[r.length - 1] > 1500) return null;
  const c = (r.length - 1) / ((r[r.length - 1] - r[0]) / 1000);
  return c > 1.0 && c < 3.0 ? c : null;
}
function strideNow() {
  if (prefs.stride_calibrated) return prefs.stride;
  if ((prefs.auto_n || 0) >= 10) return prefs.auto_stride;
  const cad = cadence(), pace = cad ? Math.max(0.5, Math.min(0.9, 0.36 + 0.19 * cad)) : 0.70;
  if ((prefs.auto_n || 0) > 0) { const w = prefs.auto_n / 10; return w * prefs.auto_stride + (1 - w) * pace; }  // blend in early GPS samples
  return pace;
}
const strideSource = () => prefs.stride_calibrated ? "measured" : (prefs.auto_n || 0) >= 10 ? `learnt from GPS (${prefs.auto_n} samples)` : (prefs.auto_n || 0) > 0 ? `learning (${prefs.auto_n} of 10 GPS samples)` : "average, adjusted for walking pace";
function learnStride(g) {
  if (prefs.stride_calibrated || !motionLive()) return;
  const cad = cadence(), spd = g.spd;
  if (!cad || spd == null || spd < 0.6 || spd > 2.5 || g.acc > 20) return;
  if (stepHeads.length >= 6) { const last = stepHeads.slice(-6); if (Math.max(...last.map(v => Math.abs(norm180(v - last[5])))) > 15) return; }  // steady, straight walking only
  const sample = spd / cad; if (sample < 0.4 || sample > 1.0) return;
  const n = prefs.auto_n || 0, a = Math.max(0.12, 1 / (n + 1));
  prefs.auto_stride = n ? prefs.auto_stride + a * (sample - prefs.auto_stride) : sample; prefs.auto_n = n + 1;
  rec("stride", [g.t, +sample.toFixed(3), +prefs.auto_stride.toFixed(3), +cad.toFixed(2), +spd.toFixed(2)]);
  if (prefs.auto_n % 5 === 0) savePrefs();
  PF.retro();
}
function onStep(t) {
  S.steps++; rec("step", t); stepTimes.push(t); if (stepTimes.length > 30) stepTimes.shift();
  if (STR.on) { STR.n++; $("gStrLive").textContent = STR.n + " steps detected"; }
  if (S.heading == null || !GD) return;
  PF.step(S.heading);
  stepHeads.push(S.heading); if (stepHeads.length > 12) stepHeads.shift();
  learnCompass();
  cornerCheck();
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
// "Shops on my left / right": with the street you're on, this fixes which way you're facing straight away.
function shopsSide(side) {
  const e = whereAmI(); if (!e) { say("I don't know where you are yet."); return; }
  let b, z;
  if (G.active && G.door && Math.abs(sideOf(G.door, e)) < 14) {   // on the target door's pavement: use its shopfront
    const o = G.door.info.out; const inward = bearing(0, 0, -o[0], -o[1]);
    b = side === "left" ? (inward + 90) % 360 : (inward + 270) % 360;
  } else {
    const s = streetNear(e.x, e.y, 30, true) || streetNear(e.x, e.y, 30); if (!s) { say("I can't find the street here."); return; }
    const vx = Math.sin(rad(s.brg)), vy = Math.cos(rad(s.brg));
    const px = e.x - s.x0, py = e.y - s.y0; z = vx * py - vy * px;          // > 0: you are left of the street centre line
    b = (side === "left") === (z > 0) ? s.brg : (s.brg + 180) % 360;
  }
  setVirtualHeading(b, "you (shops on your " + side + ")"); logEv("shops_side", side + " -> " + Math.round(b));
  beep(990, 0.1); say(`Thanks. You're facing ${cardOf(b)}.` + (G.active ? ` ${G.door.name} is ${relDir(norm180(bearing(e.x, e.y, G.door.x, G.door.y) - b))}.` : ""), true);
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
  o.connect(g).connect(AC.destination); o.start(t0); o.stop(t0 + dur + 0.02);
}
function chime() { beep(660, 0.25, 0.3, 0, "sine", "chime"); beep(880, 0.25, 0.3, 0.18, "sine", "chime"); beep(1320, 0.5, 0.3, 0.36, "sine", "chime"); }
let voice = null;
function pickVoice() { const v = speechSynthesis.getVoices(); voice = v.find(x => x.lang === "en-GB") || v.find(x => x.lang && x.lang.startsWith("en")) || null; }
if ("speechSynthesis" in window) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }
function fixUnits(t) { return t.replace(/\b1 metres\b/g, "1 metre"); }
let SPEAKING = false, speakUntil = 0; const UTTS = [];   // keep utterances referenced (iOS drops onend otherwise)
function speechDone() { if (speechSynthesis.speaking || speechSynthesis.pending) return; if (SPEAKING) rec("speech", [Date.now(), "all_done"]); SPEAKING = false; setTimeout(() => { wakeAudio(); nextTick = 0; }, 250); }
setInterval(() => { if (SPEAKING && Date.now() > speakUntil && !speechSynthesis.speaking) speechDone(); }, 500);   // safety net if iOS never reports the end
function say(text, interrupt = true, onDone) {
  text = fixUnits(text);
  if (prefs.speech === "voiceover") {     // VoiceOver reads it, so the two voices don't talk over each other
    const L = $("gLive"); L.textContent = ""; setTimeout(() => { L.textContent = text; }, 60);
    rec("said", [Date.now(), text, "voiceover"]); return;
  }
  if (!("speechSynthesis" in window)) return;
  if (interrupt) speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text); if (voice) u.voice = voice; u.lang = "en-GB"; u.rate = 1.05;
  u.onstart = () => rec("speech", [Date.now(), "start", text]);
  u.onend = u.onerror = ev => { rec("speech", [Date.now(), ev && ev.type === "error" ? "error " + (ev.error || "") : "end", text]);
    UTTS.splice(UTTS.indexOf(u), 1); speechDone(); if (onDone) { const f = onDone; onDone = null; f(); } };
  if (onDone) setTimeout(() => { if (onDone) { const f = onDone; onDone = null; f(); } }, 1500 + text.length * 75);   // if iOS never reports the end
  SPEAKING = true; speakUntil = Math.max(speakUntil, Date.now()) + 1500 + text.length * 75; UTTS.push(u);
  speechSynthesis.speak(u); rec("said", [Date.now(), text, interrupt ? "interrupting" : "queued"]);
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
  SES = { id: "s" + Date.now(), started: new Date().toISOString(), app: "waychain-guide", version: 1, ua: navigator.userAgent,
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

// ---------------------------------------------------------------- stride calibration
const STR = { on: false, n: 0, t0: 0 };
$("gStrideBtn").onclick = () => { if (!S.started) { say("Please start sensors first."); return; } show("scStride"); say("Stride calibration. Type the length, then tap Start and walk it, counting your steps."); };
$("gStrBack").onclick = () => { STR.on = false; show("scSetup"); refreshStatus(); };
$("gStrGo").onclick = () => {
  if (!STR.on) { STR.on = true; STR.n = 0; STR.t0 = Date.now(); $("gStrGo").textContent = "Stop"; $("gStrLive").textContent = "0 steps detected"; beep(880, 0.1); say("Go. Count your steps."); }
  else { STR.on = false; $("gStrGo").textContent = "Start again"; beep(660, 0.2); say(`Stopped. ${STR.n} steps detected. Now type how many steps you counted, then save.`); }
};
$("gStrSave").onclick = () => {
  const dist = parseFloat($("gStrDist").value), counted = parseInt($("gStrCount").value, 10);
  const n = counted > 0 ? counted : STR.n;
  if (!(dist > 2) || !(n > 2)) { say("Please enter the length, and walk it first."); return; }
  prefs.stride = Math.round(dist / n * 1000) / 1000; prefs.stride_calibrated = true;
  prefs.detector_ratio = STR.n && counted ? Math.round(STR.n / counted * 100) / 100 : null; savePrefs();
  SES.calibrations.push({ t: new Date().toISOString(), length_m: dist, counted, detected: STR.n, stride_m: prefs.stride, seconds: Math.round((Date.now() - STR.t0) / 1000) });
  SES.stride_m = prefs.stride; SES.stride_calibrated = true; persist();
  let msg = `Saved. Your stride is ${Math.round(prefs.stride * 100)} centimetres.`;
  if (prefs.detector_ratio && Math.abs(prefs.detector_ratio - 1) > 0.1) msg += ` Note: the phone counted ${STR.n} steps and you counted ${counted}, so step detection is off by ${Math.round(Math.abs(prefs.detector_ratio - 1) * 100)} percent.`;
  say(msg); show("scSetup"); refreshStatus();
};

// ---------------------------------------------------------------- choosing a door
function doorsList() {
  if (typeof features === "undefined" || !GD) return [];
  return features.filter(f => GD.doors[f.properties.id]).map(f => {
    const p = f.properties, d = GD.doors[p.id];
    return { id: p.id, osm_id: p.osm_id, name: p.name, x: d.x, y: d.y, info: d, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0],
             method: p.method, confidence: p.confidence, colour: p.confidence_colour, status: p.status, street: p.street };
  });
}
function whereAmI() {
  if (PF.ready()) { const e = PF.est(); return { x: e.x, y: e.y, sd: e.sd }; }
  if (S.gps) { const [x, y] = ll2xy(S.gps.lat, S.gps.lon); return { x, y, sd: S.gps.acc }; }
  return null;
}
let listCount = 6;
function nearest(n) {
  const me = whereAmI(); if (!me) return [];
  return doorsList().map(d => Object.assign(d, { dist: Math.hypot(d.x - me.x, d.y - me.y) })).sort((a, b) => a.dist - b.dist).slice(0, n);
}
const tag = d => d.method === "survey" ? "" : (d.status === "frontage only" ? ", frontage only" : "");
function showChoose(speak = true, prefix = "") {
  show("scChoose");
  const me = whereAmI();
  const gpsOnly = PF.lastReset && /gps/.test(PF.lastReset.why);
  $("gWhere").textContent = (me ? `Position known to about ±${Math.round(me.sd)} m. ` : "Waiting for position… ") +
    (gpsOnly ? "Best results: first stand at a shop door you know and tap the orange button below." : "");
  const L = nearest(listCount);
  $("gDoorList").innerHTML = "";
  L.forEach(d => {
    const b = document.createElement("button"); b.className = "big";
    b.textContent = `${d.name}, ${Math.round(d.dist)} m${tag(d)}`; b.onclick = () => startGuide(d);
    $("gDoorList").appendChild(b);
  });
  if (speak && L.length) say(prefix + "Doors nearby: " + L.map(d => `${d.name}, ${Math.round(d.dist)} metres${tag(d)}`).join(". ") + ".");
}
$("gToChoose").onclick = () => { listCount = 6; showChoose(); };
$("gMore").onclick = () => { listCount += 6; showChoose(); };
$("gRepeatList").onclick = () => showChoose(true);
$("gChooseBack").onclick = () => { show("scSetup"); refreshStatus(); };
$("gAtDoorNow").onclick = () => {
  show("scAtDoorPick"); $("gAtDoorList").innerHTML = "";
  nearest(8).forEach(d => { const b = document.createElement("button"); b.className = "big"; b.textContent = `${d.name}, ${Math.round(d.dist)} m`;
    b.onclick = () => { snapshot(d, "standing_at_door_start"); const o = d.info.out;
      PF.init(d.x + o[0] * 1.0, d.y + o[1] * 1.0, 2.5, "start_at_door: " + d.name, 10); beep(880, 0.1); showChoose(true, `Saved. Tracking from ${d.name}. `); };
    $("gAtDoorList").appendChild(b); });
  say("Which door are you at? " + nearest(8).map(d => d.name).join(", "));
};
$("gAtDoorBack").onclick = () => showChoose(false);

// ---------------------------------------------------------------- guiding
let loop = null, nextTick = 0, ticksOn = true;
function startGuide(d) {
  if (!PF.ready()) { say("I don't know where you are yet. Wait for GPS, or tell me which door you are standing at."); return; }
  const e = PF.est();
  G = { active: true, door: d, t0: Date.now(), lastHint: 0, lastBand: null, passed: {}, warnedBeyond: false, arrived: false,
        startAlong: alongOf(d, e), att: { log: { gps: [], step: [], hd: [], est: [], acc: [], rot: [], ev: [], said: [] }, at_door: [] } };
  G.fromGpsOnly = !!(PF.lastReset && /gps/.test(PF.lastReset.why));
  G.att.meta = { id: "a" + Date.now(), started: new Date().toISOString(), door: { id: d.id, osm_id: d.osm_id, name: d.name, lat: d.lat, lon: d.lon,
                 method: d.method, confidence: d.confidence, status: d.status, frontage: d.info.frontage, out: d.info.out },
                 start: { est: { x: +e.x.toFixed(2), y: +e.y.toFixed(2), sd: +e.sd.toFixed(2) }, gps: S.gps ? { lat: S.gps.lat, lon: S.gps.lon, acc: S.gps.acc } : null,
                          last_reset: PF.lastReset, steps_since_reset: PF.stepsSinceReset }, stride_m: +strideNow().toFixed(3), stride_source: strideSource(), origin: O };
  logEv("guide_start", d.name);
  show("scGuide"); $("gTarget").textContent = d.name; $("gMute").textContent = "Ticks on"; ticksOn = true;
  hint(true); clearInterval(loop); loop = setInterval(tickLoop, 100);
}
function alongOf(d, e) { const f = d.info.fdir; return (e.x - d.x) * f[0] + (e.y - d.y) * f[1]; }
function sideOf(d, e) { const o = d.info.out; return (e.x - d.x) * o[0] + (e.y - d.y) * o[1]; }
function relDir(rb) {
  const a = Math.abs(rb), s = rb < 0 ? "left" : "right";
  if (a < 12) return "straight ahead"; if (a < 60) return "ahead on your " + s; if (a < 120) return "on your " + s; return "behind you";
}
function walkSign() { // +1 if walking towards the frontage's "plus" direction
  if (S.heading == null) return 1; const f = G.door.info.fdir; const hx = Math.sin(rad(S.heading)), hy = Math.cos(rad(S.heading));
  return hx * f[0] + hy * f[1] >= 0 ? 1 : -1;
}
// Which way to walk. On the door's own pavement (in front of its shopfront) you walk ALONG the shops,
// not straight at the door through the buildings; only in the last 3 m (or off that pavement) do we point at the door.
// ---- route finding: a walkable path round the buildings to a point 1 m in front of the door ----
const CELLM = 0.5, ROADK = new Set(["primary", "secondary", "tertiary", "trunk", "residential", "unclassified", "living_street"]);
function blockedPt(x, y) {   // inside a building, or within 0.4 m of one
  return inBuilding(x, y) || inBuilding(x + 0.4, y) || inBuilding(x - 0.4, y) || inBuilding(x, y + 0.4) || inBuilding(x, y - 0.4);
}
// within 1.1 m of a wall: allowed, but routes prefer the middle of the pavement (position is only known to 1-3 m)
function nearWall(x, y) { for (let a = 0; a < 8; a++) { const t = a * Math.PI / 4; if (inBuilding(x + 1.1 * Math.cos(t), y + 1.1 * Math.sin(t))) return true; } return false; }
function clearLine(x0, y0, x1, y1, wide) { const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 0.25); for (let i = 1; i < n; i++) { const x = x0 + (x1 - x0) * i / n, y = y0 + (y1 - y0) * i / n; if (blockedPt(x, y) || (wide && nearWall(x, y))) return false; } return true; }
function findPath(sx, sy, gx, gy) {
  const m = 25, x0 = Math.min(sx, gx) - m, y0 = Math.min(sy, gy) - m, W_ = Math.ceil((Math.max(sx, gx) + m - x0) / CELLM), H_ = Math.ceil((Math.max(sy, gy) + m - y0) / CELLM);
  if (W_ * H_ > 250000) return null;
  const idx = (i, j) => j * W_ + i, cx = i => x0 + (i + 0.5) * CELLM, cy = j => y0 + (j + 0.5) * CELLM;
  const blk = new Int8Array(W_ * H_).fill(-1), cost = new Float32Array(W_ * H_).fill(Infinity), from = new Int32Array(W_ * H_).fill(-1), done = new Uint8Array(W_ * H_);
  const isBlk = k => { if (blk[k] < 0) { const i = k % W_, j = (k / W_) | 0; blk[k] = blockedPt(cx(i), cy(j)) ? 1 : 0;
      if (!blk[k]) { const s = streetNear(cx(i), cy(j), 3); if (s && ROADK.has(s.kind)) blk[k] = 2; else if (nearWall(cx(i), cy(j))) blk[k] = 3; } } return blk[k]; };   // 2 = roadway (costly), 3 = close to a wall (avoid)
  const si = Math.floor((sx - x0) / CELLM), sj = Math.floor((sy - y0) / CELLM), gi = Math.floor((gx - x0) / CELLM), gj = Math.floor((gy - y0) / CELLM);
  const S0 = idx(si, sj), G0 = idx(gi, gj), h = k => { const i = k % W_, j = (k / W_) | 0, dx = Math.abs(i - gi), dy = Math.abs(j - gj); return (Math.max(dx, dy) + 0.414 * Math.min(dx, dy)) * CELLM; };
  const open = [[h(S0), S0]]; cost[S0] = 0; blk[S0] = 0; blk[G0] = 0;
  const push = it => { open.push(it); let n = open.length - 1; while (n > 0) { const q = (n - 1) >> 1; if (open[q][0] <= open[n][0]) break; [open[q], open[n]] = [open[n], open[q]]; n = q; } };
  const pop = () => { const top = open[0], last = open.pop(); if (open.length) { open[0] = last; let n = 0; for (;;) { const l = 2 * n + 1, r = l + 1; let s = n;
      if (l < open.length && open[l][0] < open[s][0]) s = l; if (r < open.length && open[r][0] < open[s][0]) s = r; if (s === n) break; [open[s], open[n]] = [open[n], open[s]]; n = s; } } return top; };
  let it = 0;
  while (open.length && it++ < 200000) {
    const [, k] = pop(); if (done[k]) continue; done[k] = 1; if (k === G0) break;
    const i = k % W_, j = (k / W_) | 0;
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) { if (!di && !dj) continue;
      const ni = i + di, nj = j + dj; if (ni < 0 || nj < 0 || ni >= W_ || nj >= H_) continue; const nk = idx(ni, nj); const b = isBlk(nk); if (b === 1) continue;
      const step = (di && dj ? 1.414 : 1) * CELLM * (b === 2 ? 6 : b === 3 ? 4 : 1), nc = cost[k] + step;
      if (nc < cost[nk]) { cost[nk] = nc; from[nk] = k; push([nc + h(nk), nk]); } }
  }
  if (from[G0] < 0 && G0 !== S0) return null;
  const pts = []; for (let k = G0; k >= 0; k = from[k]) { pts.push([cx(k % W_), cy((k / W_) | 0)]); if (k === S0) break; }
  pts.reverse(); pts[0] = [sx, sy]; pts[pts.length - 1] = [gx, gy];
  const out = [pts[0]]; let a = 0;                       // straighten: keep only the corners you actually need
  while (a < pts.length - 1) { let b = pts.length - 1; while (b > a + 1 && !clearLine(pts[a][0], pts[a][1], pts[b][0], pts[b][1], true)) b--; out.push(pts[b]); a = b; }
  return out;
}
function pathLen(P) { let L = 0; for (let i = 1; i < P.length; i++) L += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]); return L; }
function getPath(d, e) {
  const gx = d.x + d.info.out[0] * 1.0, gy = d.y + d.info.out[1] * 1.0, now = Date.now(), C = G.pathCache;
  if (C && C.door === d.id && now - C.t < 2500 && Math.hypot(C.sx - e.x, C.sy - e.y) < 2) return C.P;
  let sx = e.x, sy = e.y;
  if (blockedPt(sx, sy)) { for (let r = 0.5; r <= 4; r += 0.5) { let ok = false; for (let a = 0; a < 16 && !ok; a++) { const tx = e.x + r * Math.cos(a * Math.PI / 8), ty = e.y + r * Math.sin(a * Math.PI / 8); if (!blockedPt(tx, ty)) { sx = tx; sy = ty; ok = true; } } if (ok) break; } }
  const P = findPath(sx, sy, gx, gy); G.pathCache = { door: d.id, t: now, sx: e.x, sy: e.y, P };
  if (P) rec("route", [now, P.map(q => [+q[0].toFixed(1), +q[1].toFixed(1)])]);
  return P;
}
function sideWalls(x, y, brg) {   // which side has buildings close by, as you walk in direction brg
  const lx = -Math.cos(rad(brg)), ly = Math.sin(rad(brg));    // unit vector to your left
  const L = [1.5, 2.5, 3.5].some(r => inBuilding(x + lx * r, y + ly * r)), R = [1.5, 2.5, 3.5].some(r => inBuilding(x - lx * r, y - ly * r));
  return L && !R ? "left" : R && !L ? "right" : null;
}
function clockOf(rb) { const h = Math.round(((rb % 360) + 360) % 360 / 30) % 12; return h === 0 ? 12 : h; }
function route(d, e) {
  const dist = Math.hypot(d.x - e.x, d.y - e.y), o = d.info.out;
  const ax = dist > 2 ? d.x + o[0] * 1.5 : d.x, ay = dist > 2 ? d.y + o[1] * 1.5 : d.y;
  return { mode: "direct", brg: bearing(e.x, e.y, ax, ay), dist };
}
function routePath(d, e) {   // (not used: walkable-route finder kept for later)
  const near = Math.hypot(d.x - e.x, d.y - e.y);
  if (near > 3.5) {
    const P = G.active ? getPath(d, e) : null;
    if (P && P.length >= 2) {
      // aim at a point 4 m ahead along the path; warn about the next bend within 12 m
      let acc = 0, aim = P[P.length - 1];
      for (let i = 1; i < P.length; i++) { const sl = Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
        if (acc + sl >= 2.5) { const t = (2.5 - acc) / sl; aim = [P[i - 1][0] + (P[i][0] - P[i - 1][0]) * t, P[i - 1][1] + (P[i][1] - P[i - 1][1]) * t]; break; } acc += sl; }
      const brg = bearing(e.x, e.y, aim[0], aim[1]);
      let bend = null, d0 = Math.hypot(P[1][0] - P[0][0], P[1][1] - P[0][1]);
      for (let i = 1; i < P.length - 1 && d0 < 12; i++) {
        const b1 = bearing(P[i - 1][0], P[i - 1][1], P[i][0], P[i][1]), b2 = bearing(P[i][0], P[i][1], P[i + 1][0], P[i + 1][1]), tn = norm180(b2 - b1);
        if (Math.abs(tn) > 35) { bend = { at: d0, dir: tn < 0 ? "left" : "right", sharp: Math.abs(tn) > 70 }; break; }
        d0 += Math.hypot(P[i + 1][0] - P[i][0], P[i + 1][1] - P[i][1]);
      }
      return { mode: "path", brg, dist: pathLen(P), shops: sideWalls(e.x, e.y, brg), bend };
    }
  }
  return routeStraight(d, e);
}
function routeStraight(d, e) {
  const a = alongOf(d, e), s = sideOf(d, e), f = d.info.fdir, o = d.info.out;
  if (s > -1 && s < 14 && Math.abs(a) > 3) {
    const w = a > 0 ? [-f[0], -f[1]] : [f[0], f[1]], inn = [-o[0], -o[1]];
    const z = w[0] * inn[1] - w[1] * inn[0];            // > 0: the shops are on your left as you walk
    return { mode: "along", brg: bearing(0, 0, w[0], w[1]), dist: Math.abs(a), shops: z > 0 ? "left" : "right" };
  }
  return { mode: "direct", brg: bearing(e.x, e.y, d.x, d.y), dist: s > -1 && s < 8 ? Math.abs(a) : Math.hypot(d.x - e.x, d.y - e.y) };
}
function turnWords(rb) {
  const a = Math.abs(rb), s = rb < 0 ? "left" : "right";
  if (a <= 30) return ""; if (a <= 60) return `Turn a little to your ${s}. `; if (a <= 135) return `Turn a quarter turn to your ${s}. `; return "Turn around. ";
}
// Pitch for how far you are facing away from the way to walk: 0° = 1760 Hz down to 180° = 220 Hz (three octaves),
// on a musical (logarithmic) scale and curved so that small turns near straight ahead change the pitch the most.
function pitchFor(rb) { const t = Math.pow(Math.min(180, Math.abs(rb)) / 180, 0.7); return 1760 * Math.pow(220 / 1760, t); }
// Tick speed: a step quicker for every 2 metres closer over the last 30 metres. 30 m or more: about 2 ticks a
// second; under 2 m: about 8 a second. Each 2 m step is the same proportion quicker, so every step is noticeable.
function tickGap(dist) { const band = Math.max(0, Math.min(15, Math.floor(dist / 2))); return Math.round(120 * Math.pow(480 / 120, band / 15)); }
function hint(force) {
  const d = G.door, e = PF.est(), dist = Math.hypot(d.x - e.x, d.y - e.y);
  say(`${d.name}, ${Math.round(dist)} metres.`, !!force); G.lastHint = Date.now(); rec("hint", [Date.now(), +dist.toFixed(1), S.heading == null ? null : Math.round(S.heading)]);
}
// Turn coaching: uses the phone's facing direction live while the walker turns on the spot
function turnCoach(rb, now) {
  const T = G.turning; if (!T) return;
  const a = Math.abs(rb);
  if (now - T.t > 20000) { G.turning = null; return; }
  if (a < 15) { if (!T.good) T.good = now; if (now - T.good > 500) { G.turning = null; say("Stop. That's the way. Walk forward.", false); logEv("turn_ok", Math.round(rb)); } return; }
  T.good = 0;
  if (a < T.best) T.best = a;
  if (!T.warned && a > T.best + 35 && now - T.t > 1200) { T.warned = true; T.t = now; say(`Other way. Turn to your ${rb < 0 ? "left" : "right"}.`, false); logEv("turn_wrong", Math.round(rb)); }
}
function tickLoop() {
  if (!G.active || !PF.ready()) return;
  const d = G.door, e = PF.est(), now = Date.now();
  const a = alongOf(d, e), lat = Math.abs(sideOf(d, e));
  // on the pavement in front of the frontage, "distance" = how far along the shopfront the door still is
  const R = route(d, e), dist = R.dist;
  const rb = S.heading == null ? 0 : norm180(R.brg - S.heading);   // ticks' pitch: highest when facing the way to walk
  $("gDist").textContent = `${Math.round(dist)} m`;
  $("gDir").textContent = `${AC && AC.state !== "running" ? "SOUND " + AC.state.toUpperCase() + " – tap screen · " : ""}${S.heading == null ? "direction unknown" : "facing " + Math.round(Math.abs(rb)) + "° off the way to walk"} · position ±${Math.round(e.sd)} m · ${Math.round(PF.stepsSinceReset)} steps since last reset${S.headSrc && S.headSrc !== "compass" ? " · direction from " + S.headSrc : ""}`;
  if (now - (G.lastEstRec || 0) > 1000) { G.lastEstRec = now; rec("est", [now, +e.x.toFixed(2), +e.y.toFixed(2), +e.sd.toFixed(2)]); }
  // ticks: faster when closer; pitch rises as you face the door
  if (ticksOn && !G.arrived && !SPEAKING && now + 100 >= nextTick) {
    if (nextTick < now - 50) nextTick = now;                       // after a pause (speech), start again straight away
    beep(pitchFor(rb), 0.07, 0.6, Math.max(0, (nextTick - now) / 1000), "triangle", "tick " + Math.round(rb) + "deg " + dist.toFixed(1) + "m gap" + tickGap(dist));
    nextTick += tickGap(dist);
  }
  // spoken hints: on distance bands and every 15 s
  const band = dist > 20 ? 99 : dist > 10 ? 20 : dist > 5 ? 10 : 5;
  if (G.lastBand == null) G.lastBand = band;
  else if (band < G.lastBand) { G.lastBand = band; hint(); }
  // arrival: within 1.5 m, or walked past the door along its frontage
  const moved = PF.stepsSinceReset > 2 || now - G.t0 > 8000;
  const crossed = G.startAlong != null && Math.sign(a) !== Math.sign(G.startAlong) && Math.abs(G.startAlong) > 1 && lat < 14;
  if (!G.arrived && moved && dist < 1.0) arrive("within_1m");
}
function arrive(why) {
  G.arrived = true; const d = G.door, e = PF.est();
  const rb = S.heading == null ? 0 : norm180(bearing(e.x, e.y, d.x, d.y) - S.heading);
  chime(); setTimeout(() => say(`Arrived at ${d.name}. Ask your helper to record the result on the screen.`, false), 900);
  const [la, lo] = xy2ll(e.x, e.y);
  G.att.meta.arrival = { t: new Date().toISOString(), why, est: { x: +e.x.toFixed(2), y: +e.y.toFixed(2), lat: +la.toFixed(7), lon: +lo.toFixed(7), sd: +e.sd.toFixed(2) },
                         est_to_map_door_m: +Math.hypot(d.x - e.x, d.y - e.y).toFixed(2), est_along_m: +alongOf(d, e).toFixed(2), est_out_m: +sideOf(d, e).toFixed(2),
                         gps_bias_est: e.gps_bias.map(v => +v.toFixed(1)), compass_correction_deg: 0, compass_street_diff_logged: +CMP.off.toFixed(1), heading: S.heading, steps_since_reset: PF.stepsSinceReset,
                         gps: S.gps ? { lat: S.gps.lat, lon: S.gps.lon, acc: S.gps.acc, age_s: (Date.now() - S.gps.t) / 1000 } : null };
  logEv("arrived", why); showResult();
}
$("gHint").onclick = () => G.active && hint(true);
$("gMute").onclick = () => { ticksOn = !ticksOn; $("gMute").textContent = ticksOn ? "Ticks on" : "Ticks off"; };
function markTap(kind) { const e = PF.ready() ? PF.est() : null; logEv(kind, { est: e && [+e.x.toFixed(2), +e.y.toFixed(2)], sd: e && +e.sd.toFixed(2), heading: S.heading == null ? null : Math.round(S.heading), steps: S.steps, gps: S.gps ? { lat: S.gps.lat, lon: S.gps.lon, acc: S.gps.acc } : null }); beep(990, 0.12); }

$("gAtDoor").onclick = () => { if (!G.active) return; snapshot(G.door, "at_real_door_during_guidance"); logEv("at_door_tap", G.door.name); beep(1200, 0.15); say("Saved: you are at the door.");
  if (!G.arrived) { G.att.meta.arrival = G.att.meta.arrival || null; G.arrived = true; G.att.meta.reached_by_user = true; showResult(); } };
$("gArrivedManual").onclick = () => { if (G.active && !G.arrived) arrive("user_said_arrived"); };
$("gStop").onclick = () => { if (!G.active) return; G.att.meta.result = { outcome: "stopped", t: new Date().toISOString() }; endAttempt(); showChoose(false); say("Stopped."); };
$("gDebug").onclick = () => { $("gd").classList.remove("open"); hideBehind(false); drawDebug(); toast2("Tap Guide to go back"); };

// ---------------------------------------------------------------- result
const RES = { outcome: null, steps: 0, dir: null, sure: null };
const OUTCOMES = [["at_door", "At the door"], ["within_1m", "Within 1 m"], ["within_2m", "Within 2 m"], ["2_5m", "2 to 5 m"], ["more_5m", "More than 5 m"], ["wrong_shop", "Wrong shop"]];
function showResult() {
  clearInterval(loop); show("scResult"); Object.assign(RES, { outcome: null, steps: 0, dir: null, sure: null });
  $("gResFor").textContent = `Target: ${G.door.name}. Look up now and record where the real door is.`;
  $("gOutcome").innerHTML = ""; OUTCOMES.forEach(([k, l]) => { const b = document.createElement("button"); b.textContent = l; b.dataset.k = k;
    b.onclick = () => { RES.outcome = k; [...$("gOutcome").children].forEach(c => c.classList.toggle("sel", c === b)); }; $("gOutcome").appendChild(b); });
  $("gStepN").textContent = "0"; ["gShort", "gPast", "gBeside", "gSure", "gRough", "gGuess"].forEach(i => $(i).classList.remove("sel"));
}
$("gStepMinus").onclick = () => { RES.steps = Math.max(0, RES.steps - 1); $("gStepN").textContent = RES.steps; };
$("gStepPlus").onclick = () => { RES.steps++; $("gStepN").textContent = RES.steps; };
[["gShort", "short"], ["gPast", "past"], ["gBeside", "at"]].forEach(([i, v]) => $(i).onclick = () => { RES.dir = v; ["gShort", "gPast", "gBeside"].forEach(j => $(j).classList.toggle("sel", j === i)); });
[["gSure", "sure"], ["gRough", "roughly"], ["gGuess", "guess"]].forEach(([i, v]) => $(i).onclick = () => { RES.sure = v; ["gSure", "gRough", "gGuess"].forEach(j => $(j).classList.toggle("sel", j === i)); });
$("gResAtDoor").onclick = () => { snapshot(G.door, "at_real_door_after_arrival"); logEv("at_door_tap_after", G.door.name); beep(1200, 0.15); say("Saved: you are at the real door."); };
$("gResSave").onclick = () => {
  if (!RES.outcome) { say("Please choose a result first."); return; }
  G.att.meta.result = { outcome: RES.outcome, steps_from_door: RES.steps, short_or_past: RES.dir, certainty: RES.sure, stride_m: +strideNow().toFixed(3), stride_source: strideSource(),
                        metres_from_door: +(RES.steps * strideNow()).toFixed(2), t: new Date().toISOString() };
  endAttempt(); say("Saved."); showChoose(false);
};
function endAttempt() {
  clearInterval(loop);
  if (G.att) { G.att.meta.ended = new Date().toISOString(); SES.attempts.push(Object.assign({}, G.att.meta, { log: G.att.log, at_door: G.att.at_door })); }
  G = { active: false }; persist();
}

// ---------------------------------------------------------------- compass, pinpoint, facing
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
function turnToFace(d) {
  if (S.heading == null) return "should be next to you";
  const o = d.info.out, t = norm180(bearing(0, 0, -o[0], -o[1]) - S.heading), s = t < 0 ? "left" : "right";
  if (Math.abs(t) < 20) return "should be straight in front of you";
  if (Math.abs(t) < 60) return `should be slightly to your ${s}`;
  if (Math.abs(t) < 135) return `should be on your ${s}. Turn ${s} to face it`;
  return "should be behind you. Turn around to face it";
}
function speakFacing() {
  if (S.heading == null) { say("I don't know your direction yet. Walk a few steps, or tap Shops on my left, or Shops on my right."); return; }
  let t = `You're facing ${cardOf(S.heading)}`;
  const me = whereAmI(); const s = me && streetNear(me.x, me.y, 25, true);
  if (s) { let dd = Math.abs(norm180(S.heading - s.brg)); dd = Math.min(dd, 180 - dd); t += dd < 30 ? `, along ${s.name}` : dd > 60 ? `, across ${s.name}` : `, at an angle to ${s.name}`; }
  if (G.active && me) { const d = G.door, rb = norm180(bearing(me.x, me.y, d.x, d.y) - S.heading); t += `. ${d.name}, ${clockOf(rb)} o'clock, ${Math.round(Math.hypot(d.x - me.x, d.y - me.y))} metres`; }
  if (me) t += `. My position is good to about ${Math.round(me.sd)} metres`;
  if (S.headAcc > 25) t += ". The compass is unsure: wave the phone in a figure of eight";
  say(t + ".");
}
$("gFacing").onclick = speakFacing;
$("gShopsL2").onclick = () => shopsSide("left"); $("gShopsR2").onclick = () => shopsSide("right");
$("gShopsL").onclick = () => shopsSide("left"); $("gShopsR").onclick = () => shopsSide("right"); $("gFacing2").onclick = speakFacing;

function drawCompass(svg, rb) {
  const h = S.heading;
  if (h == null) { svg.innerHTML = `<circle r="92" fill="#000" stroke="#555" stroke-width="4"/><text y="8" text-anchor="middle" fill="#bbb" font-size="20">no compass</text>`; return; }
  let s = `<circle r="92" fill="#000" stroke="#555" stroke-width="4"/><g transform="rotate(${-h})">`;
  for (let a = 0; a < 360; a += 30) s += `<line x1="0" y1="-92" x2="0" y2="${a % 90 ? -84 : -78}" stroke="#888" stroke-width="3" transform="rotate(${a})"/>`;
  ["N", "E", "S", "W"].forEach((l, i) => { const a = i * 90;
    s += `<text transform="rotate(${a}) translate(0,-62) rotate(${h - a})" text-anchor="middle" dy="7" font-size="22" font-weight="700" fill="${l === "N" ? "#ff5a52" : "#ddd"}">${l}</text>`; });
  s += `</g><polygon points="0,-88 11,-66 -11,-66" fill="#fff"/>`;  // you are facing up
  if (rb != null) s += `<g transform="rotate(${rb})"><line y1="0" y2="-74" stroke="#2ecc71" stroke-width="9" stroke-linecap="round"/><circle cy="-74" r="9" fill="#2ecc71"/></g>`;
  s += `<circle r="30" fill="#111"/><text y="9" text-anchor="middle" fill="#fff" font-size="26" font-weight="700">${CARD_S[Math.round(h / 45) % 8]}</text>`;
  svg.innerHTML = s;
}
// Pinpoint: map turned so the way you face is up. Blue = where the app thinks you are (dots = its guesses,
// ring = how sure), red ring = the raw GPS dot, green = the door and its shopfront.
function drawPin(cv) {
  const ctx = cv.getContext("2d"), W = cv.width, k = W / 40;  // 40 m across
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, W);
  if (!GD || !PF.ready()) { ctx.fillStyle = "#bbb"; ctx.font = "26px sans-serif"; ctx.textAlign = "center"; ctx.fillText("waiting for position", W / 2, W / 2); return; }
  const e = PF.est(), h = rad(S.heading || 0), cs = Math.cos(h), sn = Math.sin(h);
  const T = (x, y) => { const dx = x - e.x, dy = y - e.y; return [W / 2 + (dx * cs - dy * sn) * k, W / 2 - (dx * sn + dy * cs) * k]; };
  const seen = new Set(); ctx.fillStyle = "#3a3a3a"; ctx.strokeStyle = "#666"; ctx.lineWidth = 1;
  for (let gx = Math.floor((e.x - 30) / CELL); gx <= Math.floor((e.x + 30) / CELL); gx++) for (let gy = Math.floor((e.y - 30) / CELL); gy <= Math.floor((e.y + 30) / CELL); gy++)
    for (const i of grid.get(gx + "," + gy) || []) { if (seen.has(i)) continue; seen.add(i);
      ctx.beginPath(); GD.buildings[i].forEach(([x, y], j) => { const [px, py] = T(x, y); j ? ctx.lineTo(px, py) : ctx.moveTo(px, py); }); ctx.closePath(); ctx.fill(); ctx.stroke(); }
  if (G.active && G.door) { const d = G.door, [a, b] = d.info.frontage;
    ctx.strokeStyle = "#2ecc71"; ctx.lineWidth = 5; ctx.beginPath(); ctx.moveTo(...T(a[0], a[1])); ctx.lineTo(...T(b[0], b[1])); ctx.stroke();
    const [px, py] = T(d.x, d.y); ctx.fillStyle = "#2ecc71"; ctx.beginPath(); ctx.arc(px, py, 10, 0, 7); ctx.fill(); }
  ctx.fillStyle = "rgba(77,163,255,.45)"; PF.P.forEach((q, i) => { if (i % 2) return; const [px, py] = T(q.x, q.y); ctx.fillRect(px - 2, py - 2, 4, 4); });
  if (S.gps) { const [gx, gy] = ll2xy(S.gps.lat, S.gps.lon), [px, py] = T(gx, gy); ctx.strokeStyle = "#ff5a52"; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(px, py, 9, 0, 7); ctx.stroke(); }
  ctx.strokeStyle = "#4da3ff"; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(W / 2, W / 2, Math.max(e.sd * k, 6), 0, 7); ctx.stroke();
  ctx.fillStyle = "#fff"; ctx.beginPath(); ctx.moveTo(W / 2, W / 2 - 16); ctx.lineTo(W / 2 + 11, W / 2 + 11); ctx.lineTo(W / 2 - 11, W / 2 + 11); ctx.closePath(); ctx.fill();
  ctx.fillStyle = "#ddd"; ctx.fillRect(14, W - 22, 10 * k, 5); ctx.font = "22px sans-serif"; ctx.textAlign = "left"; ctx.fillText("10 m", 14, W - 30);
}
function faceText() {
  if (S.heading == null) return "Compass: waiting";
  let t = `Facing ${cardOf(S.heading)} (${Math.round(S.heading)}°)` + (S.headSrc && S.headSrc !== "compass" ? ` – from ${S.headSrc}` : "");
  if (S.headAcc > 0) t += ` · compass ±${Math.round(S.headAcc)}°`;

  const me = whereAmI(); if (me) t += ` · position ±${Math.round(me.sd)} m`;
  return t + (S.headAcc > 25 ? " · wave the phone in a figure-of-eight" : "");
}
setInterval(() => {
  if (!$("gd").classList.contains("open")) return;
  if ($("scGuide").classList.contains("on")) {
    let rb = null; if (G.active && PF.ready() && S.heading != null) { const e = PF.est(); rb = norm180(route(G.door, e).brg - S.heading); }
    drawCompass($("gCompass"), rb); drawPin($("gPin")); $("gFaceTxt").textContent = faceText();
  } else if ($("scChoose").classList.contains("on")) { drawCompass($("gCompass2"), null); drawPin($("gPin2")); $("gFaceTxt2").textContent = faceText(); }
}, 200);

// ---------------------------------------------------------------- debug drawing on the survey map
let dbg = null;
function drawDebug() {
  if (typeof map === "undefined" || !PF.ready()) return;
  if (dbg) map.removeLayer(dbg); dbg = L.layerGroup().addTo(map);
  PF.P.forEach((p, i) => { if (i % 3) return; L.circleMarker(xy2ll(p.x, p.y), { radius: 2, color: "#0a5bd3", weight: 0, fillOpacity: .5 }).addTo(dbg); });
  const e = PF.est(); L.circle(xy2ll(e.x, e.y), { radius: e.sd, color: "#0a5bd3", weight: 2, fill: false }).addTo(dbg);
  if (S.gps) L.circle([S.gps.lat, S.gps.lon], { radius: S.gps.acc, color: "#c4302b", weight: 1, fillOpacity: .05 }).addTo(dbg);
  if (G.door) L.circleMarker([G.door.lat, G.door.lon], { radius: 8, color: "#000", weight: 3, fill: false }).addTo(dbg);
  map.setView(xy2ll(e.x, e.y), 19);
}

// ---------------------------------------------------------------- export
function sessStat() { const a = loadAll(); const n = a.sessions.reduce((s, x) => s + x.attempts.length, 0), m = a.sessions.reduce((s, x) => s + x.at_door.length, 0), u = a.sessions.filter(x => x.live_attempt).length;
  $("gSessStat").textContent = `${a.sessions.length} sessions, ${n} finished guided walks${u ? `, ${u} unfinished walk${u > 1 ? "s" : ""}` : ""}, ${m} "at the door" snapshots. About ${Math.round(JSON.stringify(a).length / 1024)} KB.`; }
$("gSessions").onclick = () => { persist(); sessStat(); show("scSessions"); };
$("gSessBack").onclick = () => { show("scSetup"); refreshStatus(); };
const exName = () => `waychain-PRIVATE-sessions-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`;
async function exportSessions() {
  persist(); const txt = JSON.stringify(Object.assign({ exported_at: new Date().toISOString(), private: "contains location data - do not publish" }, loadAll()));
  const file = new File([txt], exName(), { type: "application/json" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: "Waychain sessions" }); } catch (e) {} }
  else $("gExportDl").onclick();
}
$("gExport").onclick = exportSessions;
$("gExportTop").onclick = exportSessions;
// same button in the survey map's Export panel (that panel's own export is answers only, with no location)
(() => { const card = document.querySelector("#exportDlg .card"); if (!card) return;
  card.insertAdjacentHTML("beforeend", `<h2 style="margin:16px 0 4px">Guidance sessions</h2><div class="stats" id="gExpStats2">Private: contains your GPS positions, compass and motion readings. Save or send only to your own computer.</div><button id="gExportMap">Export session data (private file)</button>`);
  document.getElementById("gExportMap").onclick = exportSessions; })();
$("gExportDl").onclick = () => { persist(); const txt = JSON.stringify(Object.assign({ exported_at: new Date().toISOString(), private: "contains location data - do not publish" }, loadAll()));
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([txt], { type: "application/json" })); a.download = exName(); document.body.appendChild(a); a.click(); setTimeout(() => a.remove(), 1000); };
$("gClearSess").onclick = () => { if (!confirm("Delete all recorded sessions on this phone? Export them first. This cannot be undone.")) return;
  ALL = []; localStorage.removeItem(STORE); if (DB) DB.transaction("sessions", "readwrite").objectStore("sessions").clear();
  SES = null; if (S.started) newSession(); sessStat(); };

window.WaychainGuide = { pitchFor, tickGap, get SPEAKING() { return SPEAKING; }, CORNER_LOG, buildCorners, cornerCheck, get CORNERS() { return CORNERS; }, clockOf, findPath, getPath, route, strideNow, strideSource, learnStride, idbReady, loadAll, shopsSide, gpsMotion, CMP, facingCheck, streetNear, PF, S, prefs, ll2xy, xy2ll, inBuilding, get GD() { return GD; }, startGuide, doorsList, onStep, onGps, setHeading };
})();
