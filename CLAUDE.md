# Waychain / Waysono: note for Claude Code

This repository is public. Never commit walk exports, recorded locations, people's names or anyone's own door to it.

## Where things are

- This repository is the web part of the app (map, routes, ticks, speech). `waychain.js` is the main file. GitHub Pages publishes `main` at https://mggeston.github.io/entrance-check/, so a push to `main` goes live within a minute or two.
- The iPhone app is a separate native project (bundle id `com.waychain.lockedtest`). Its source is not in this repository. It should be on this computer: look for an `.xcodeproj` and `.swift` files. If you can't find it, ask the user.
- There is no code for the Meta glasses in `waychain.js`. The "Connect Meta glasses" button and the glasses messages are almost certainly in the iPhone project.
- When you change `waychain.js`, raise `BUILD` at the top and the `?v=` number in `index.html` together.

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
- Tested by replaying recorded walks. Not yet tried on a real street.

## Known problems, not started

Ask the user before starting these.

- Yaizu has no `walk_yaizu.json`, so it has no routes along pavements and no route-based road warnings. The programs that build the data are not in this repository; comments in the code mention `scripts/77_walk_network.py`, which may be on this computer.
- The position follows the compass when the phone points a different way from the walking direction, and drifted 41 m from a good GPS signal before correcting itself.
- That drift can cancel a correct arrival (`arrival_undone`).
- After the app is reopened, it can take about 12 seconds to drop an old position.
- When a door is behind you at the start, only the ticks show it. Nothing is said.

## Working with the user

- Use plain language and keep it short.
- Blind users decide for themselves how they test and travel. Don't tell them to have a sighted person with them.
