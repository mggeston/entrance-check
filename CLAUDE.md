# Waychain / Waysono: note for Claude Code

## Start here

- Live version: see `BUILD` in `waychain.js` on `main`. Build `device-52` may still be only on the branch `claude/side-road-crossings`, waiting for the user's yes. Run `git pull` first.
- The user is not a programmer. Do Job 2 first because it is quick and everything else depends on it, then Job 1, their top priority.
- Next real check: a walk with build 51 or later, then look in the export for `compass_unreliable`, `compass_ok` and the glasses messages.
- Ask before pushing to `main`: it goes live at once. Work on a branch until the user agrees.

This repository is public. Never commit walk exports, recorded locations, people's names or anyone's own door to it.

## Where things are

- This repository is the web part of the app (map, routes, ticks, speech). `waychain.js` is the main file. GitHub Pages publishes `main` at https://mggeston.github.io/entrance-check/, so a push to `main` goes live within a minute or two.
- The iPhone app is a separate native project (bundle id `com.waychain.lockedtest`). Its source is not in this repository. It should be on this computer: look for an `.xcodeproj` and `.swift` files. If you can't find it, ask the user.
- There is no code for the Meta glasses in `waychain.js`. The "Connect Meta glasses" button and the glasses messages are almost certainly in the iPhone project.
- When you change `waychain.js`, raise `BUILD` at the top and the `?v=` number in `index.html` together.

### Finding your way in `waychain.js`

Search for these names; line numbers move.

- Position: `PF` (the position estimate), `onStep`, `onGps`
- Direction: `onOrient`, `trustedHeading`, `headingFromGps`, `yawIn`, `hasTurned`
- Routes and roads: `planRoute`, `roadCrossed`, `roadAhead`, `overInfo`, `notOverStreet`
- Speech and the log: `say`, `rec`, `logEv`; guidance begins in `startGuide`
- Towns: `guide_data*.json` (doors, streets, roads), `walk_*.json` (walking map), `entrances*.geojson`. The files with no town name are St Albans.
- `corner-test/` and `route-test/` hold separate, older copies of the app. Changes to the main file don't reach them.

### Testing a change

Needs Node. Run `npm install --no-save playwright` and `npx playwright install chromium` in this folder once. To compare with an earlier version, run `git worktree add ../waychain-old <commit>` (`954ee9c` is build 50, `122eba3` is build 51). `OLD` and `NEW` can name other folders.

- `node tools/simulate.js 9800 0` (then parts 1, 2 and 3): made-up walks with compass faults, where the true position is known.
- `node tools/replay.js <walk export> 9200 0 6` (then parts 1, 2 and 3): recorded walks. The user has the export; keep it outside this folder.
- `node tools/audit.js 8801 ely,stalbans 20000`: road names and tick directions at crossings.
- `tools/roads_download.py`, then `tools/roads_add.py`: refresh the road data or add it for a new town.

If parts run at the same time, give each its own port, 10 apart. These are computer checks; they don't replace a real walk.

## Job 1: make the Meta glasses help when they are connected

This is the user's top priority.

What an export from build device-48 showed:

- Pairing had worked: the glasses reached "ready", and the Meta AI app lists Waychain as connected.
- On all three guided walks, "The glasses are not helping at the moment. Guidance carries on without them." was logged 10 to 30 ms after guidance started. That is too fast for a connection timeout, so something refuses at once.
- It retried after about 5, 10, 20, 40 and 60 seconds. Each retry logged the same message.
- "ready" was logged the moment each walk ended, so "ready" probably means "paired before", not "working now".
- The real error was never recorded, and no spoken warning was logged.

Possible causes, none confirmed. The iPhone code had not been seen when this was written:

1. Camera permission for the glasses was never granted. Check the current Meta wearables SDK documentation: it may be separate from pairing.
2. The session starts before an active pair of glasses has been found.
3. A retry reuses a failed session or an old error instead of starting again.

What to do:

1. Find the "not helping at the moment" text in the iPhone project and trace every path that leads to it.
2. Log the actual error, permission state and device state at each step, so the next export shows the cause.
3. Fix the cause. Make each retry a fresh attempt.
4. Say "ready" only when the glasses are really responding.
5. If they can't help, say so once, out loud, with what to do about it.
6. Test on the phone with the glasses. The simulator can't prove this works.

## Job 2: check the iPhone app gets the latest web files

Find out whether the iPhone app loads the web address above or has its own copy of `index.html`, `waychain.js` and the data files. If it has its own copy, update it from `main` and rebuild. An export from the phone should then say `device-51` or later.

## Already done: road crossings (device-49 and device-50)

Routes that passed a side road announced the main street instead, and the ticks pointed across it. Now:

- `roads` in each `guide_data*.json` (all towns except Yaizu) has every road for vehicles, named or not. It comes from Overture Maps release 2026-12-16 (theme transportation, type segment), cut to the walking map's area. The older `streets` list is unchanged and other features still use it.
- `roadCrossed()` picks the road whose line the route really cuts. It returns null when the route only brushes the edge of a crossing.
- `notOverStreet()` stops the ticks pointing over the street being walked along.
- At side roads the app says "Continue straight".

Checked by replaying recorded walks and by testing about 2,160 different crossings in six towns: none had ticks more than 50 degrees off the way over the road. Not yet tried on a real street. Keep this behaviour.

## Already done: position drift (device-51)

- The iPhone reports how far out its compass may be. The app ignored that, so the position drifted with every step when the compass went wrong. Now, over 30 degrees, `trustedHeading()` uses the last good direction, the gyroscope and the GPS walking direction, and GPS counts for more. It goes back to the compass after 3 seconds at 20 degrees or less. The log has `compass_unreliable` and `compass_ok`.
- The iPhone gives `rotationRate` alpha, beta, gamma about x, y, z, not z, x, y as the web standard says. `yawIn()` had the wrong order, so `hasTurned()` was unreliable too. Android keeps the standard order and has not been tested.
- Tested by replaying recorded walks and on simulated walks: with the compass 60 degrees off and a warning, 90% of positions were within 4 m, against 17 m before. Not yet tried on a real street.

## Already done: trusting GPS when it is right (device-52)

At both doors confirmed on the spot, GPS was nearer the door than the app was. Before this, GPS always had the same small weight.

- `gpsTrust()` gives each GPS reading 0 to 1, from the accuracy it claims and whether its movement fits its own speed reading and the steps counted. More trust, more weight in `PF.gps`.
- `stepLen()` sets each step's length from GPS speed while GPS can be trusted, and learns this person's own step (`prefs.step_gps`). Small steps at a door barely move the position.
- `walkCheck()` compares the walking direction by GPS with the compass. It catches a wrong compass with no warning from the phone, if the gyroscope shows the phone did not turn. If the phone is just held at an angle, only the position is corrected and the ticks follow the phone.
- Doubts are logged as `doubt` and never spoken. The user does not want "your position may be about 10 metres out".
- "(Door) is within about 5 metres." is said once in a guided walk, when the person has stopped and only GPS puts them at the door. The ticks carry on. "You've arrived" is spoken once in a walk.
- An arrival is not cancelled while good GPS says the person is still at the door. A wider change to that rule is set aside at the user's request.

Limits: GPS that is steadily wrong but claims to be accurate can't be detected. If GPS is lost at the door, small movements can still cancel an arrival. Tested on recorded and simulated walks, not yet on a real street.

An iPhone-only idea, not started: Apple's pedometer (CMPedometer) also estimates distance, and a web page can't reach it. Ask the user first.

## Known problems, not started

Ask the user before starting these.

- Yaizu has no `walk_yaizu.json`, so it has no routes along pavements and no route-based road warnings. The programs that build the data are not in this repository; comments in the code mention `scripts/77_walk_network.py`, which may be on this computer.
- A compass that is wrong from the very start of a walk, with no warning, only has its effect on the position corrected. The ticks stay wrong.
- While the compass is unreliable, ticks and left/right follow the walking direction, not the way the phone points.
- A correct arrival can still be cancelled (`arrival_undone`) when GPS is poor or missing: the app's own estimate wanders past 4 m.
- After the app is reopened, it can take about 12 seconds to drop an old position.
- When a door is behind you at the start, only the ticks show it. Nothing is said.

## Working with the user

- Use plain language and keep it short.
- Blind users decide for themselves how they test and travel. Don't tell them to have a sighted person with them.
