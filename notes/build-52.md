# Build 52: trust GPS when it is right

**Status: not live.** The user asked to publish it only if it is sure to improve position. It was not sure enough, so they chose to wait for more confirmed doors.

## What it changes

- `gpsTrust()` rates each GPS reading 0 to 1, from its claimed accuracy and whether its movement fits its own speed and the steps counted. `PF.gps` gives trusted readings more weight. This is the part in doubt.
- `stepLen()` sets step length from GPS speed and learns the person's own step.
- `walkCheck()` compares the walking direction by GPS, the compass and the gyroscope. It catches a wrong compass the phone did not warn about.
- Doubts are logged as `doubt`, never spoken.
- "(Door) is within about 5 metres." is said once in a walk, when only GPS puts the person at the door. "You've arrived" is spoken once in a walk.

## Evidence so far

Typical distance from the door at the end of a recorded walk, 12 replays each:

| Confirmed door | Build 51 | 52 without the GPS weight | Build 52 |
|---|---|---|---|
| A | 11.2 m | 6.8 m | 5.7 m |
| B | 2.2 m | 1.9 m | 1.3 m |

Average distance from the true position on simulated walks, 14 each:

| Condition | Build 51 | Build 52 |
|---|---|---|
| Compass 60 degrees off, no warning | 7.7 m | 4.0 m |
| Short steps and shuffling | 4.4 m | 2.5 m |
| Long steps | 3.8 m | 2.8 m |
| Normal walk | 3.0 m | 2.8 m (within chance) |
| GPS wanders 7 m, claims 5 m | 4.5 m | 4.4 m (within chance) |
| Poor GPS, says so | 5.3 m | 5.9 m (within chance) |
| GPS steadily 6 m off, claims 5 m | 5.4 m | 6.2 m (worse) |
| GPS steadily 10 m off, claims 5 m | 8.6 m | 10.2 m (worse) |

The app cannot tell when GPS is steadily wrong but claims to be accurate. The open question is how often that happens on real streets. A comment in `PF.gps` says it is common on high streets.

## What to do when there is a new export

The tester presses "I'm at the door" at 8 to 10 doors, on different streets, with build 51. Then:

1. `python3 tools/doors.py <export>`: how far out GPS and the app were at each door, and how often GPS was steadily wrong.
2. `node tools/doors_replay.js 9700 <export>`: the same walks in the old and new version. Set `OLD` to a folder with build 51 and `NEW` to one with build 52.
3. Tell the user plainly how many doors got nearer and how many got further. Suggested test: build 52 is nearer at most doors, and not more than about 2 m further at any. Mapped doors can be a few metres out themselves.
4. If only the GPS weight does harm, try build 52 with it off: set `more` to 0 in `PF.gps`, and use the old limits there in place of the two `trust > 0.6` ones.
5. Publish only when the user says yes.

To get the code: `git worktree add ../waychain-52 origin/claude/side-road-crossings`, or `git apply notes/build-52.patch` on build 51.
