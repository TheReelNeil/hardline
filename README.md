# Hardline

One shared space between a Windows PC and a Mac, joined by a cable.
Drop a file into the window on one machine and it appears in the window on the other.

## What is in here

- `src/engine` is the part that finds the other machine, pairs once, and keeps the two folders the same.
- `src/main.js`, `src/preload.js` and `src/ui` are the window, the tray icon, the feature switches and clipboard sharing.
- `test/run.js` runs two copies of the engine as two pretend machines and checks 31 behaviours. Run it with `npm test`.
- `.github/workflows/build.yml` makes GitHub build the Windows installer and the Mac app on every change.

## First run on each machine

1. Install and open Hardline on both machines.
2. Windows may show "Windows protected your PC". Choose More info, then Run anyway.
3. The Mac may say the app cannot be checked. Open System Settings, Privacy and Security, and choose Open Anyway.
4. Allow the network prompts: the firewall prompt on Windows and the local network prompt on the Mac.
5. Plug in the cable. Each machine shows the same four digit code. Press Pair on both. This is only done once.

The shared files live in a folder called Hardline in your home folder on each machine.
