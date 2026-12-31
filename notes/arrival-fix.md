# Arrival fix (set aside)

**Status: set aside by the user. Not in any build.** They wanted the position itself put right first.

**The problem:** after "You've arrived", the app cancels the arrival (`arrival_undone`) once its own estimate is more than 4 m from the door. The estimate is often further out than that. In two recorded walks it cancelled while GPS showed the person getting nearer the door. Shuffling was not the cause: they were still walking normally. Ignoring small steps to fix this can lose real steps.

**The fix:** `leftDoor()` cancels only after 2 seconds of steady walking with both the app and GPS more than 8 m from the door. With poor GPS, the app's distance must be over 15 m.

| Simulated | Build 52 | With the fix |
|---|---|---|
| Stays at the door, arrival cancelled | 19 of 34 | 0 of 33 |
| Really walks away, cancelled after | 2 to 7 m | 10 to 12 m |

**The limit:** it does not make "You've arrived" any more accurate. If that was said early, it stays for longer.

To try it: apply `build-52.patch`, then `arrival-fix.patch`.
