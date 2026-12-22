# Private copy on Cloudflare Pages

Upload once, sign in on any device, download the game once there, then play offline.

## Upload (on the PC)
1. `node tools/deploy_cloudflare.mjs`. Wrangler opens Cloudflare's sign-in page the first time, then asks for a site password (at least 12 characters, used nowhere else).
2. In the Cloudflare dashboard, open the project, then Settings > Runtime, and choose **Fail closed**.

The script prints the address, after checking that every file refuses visitors who have not signed in.

After changing the emulator: `bash tools/build_wemu.sh`, then `bash tools/build_wemu.sh fast`. The upload step refuses two that come from different sources, and refuses a public one that holds game code.

A device keeps the fast engine for offline play. When a newer one is online it is fetched in the background and used from the next start on.

After changing the player: `python tools/build_site.py`, `node tools/build_cloudflare.mjs`, then the upload again. Unchanged game parts are not sent twice.

Change the password: `node tools/deploy_cloudflare.mjs --new-password`. Then delete the older deployments in the dashboard, because their own addresses may still accept the old password (Inferred).

## On the iPad
1. Open the address in Safari and sign in.
2. Share > Add to Home Screen, and open Red Cliffs from the Home Screen.
3. Download the game **there**, not in Safari: the two keep separate storage. It takes 291 MB and continues if interrupted.

Saved games stay on each device. To move them, use Back up saved games and Restore saved games on the start page.

## How it stays private
- `cloudflare/_worker.js` answers every request. Only the icons and the manifest (our own art) are open. Without both secrets it serves nothing.
- The game is uploaded as AES-256-GCM parts. The key is a server secret, given only to signed-in visitors. The fast engine contains translated game code, so it is sent the same way, never as a plain file. If Cloudflare ever served files without the gate (its "fail open" mode, when the free 100,000 requests a day are used up), the parts would be unreadable.
- The key is in `work/cloudflare/pack-key.txt`, git-ignored. Losing it only means building and uploading again.
- Signing in protects the server, not a device that already has the game.
