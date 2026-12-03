# Slotter Mage for Reddit

The Reddit version of **Slotter Mage**. It's a [Devvit](https://developers.reddit.com/) web app that runs the game's Unity Web build inside a Reddit post.

- **Unity game**: lives in a separate project (`SlotterMage`). This repo only contains its exported Web build, in `public/game/`.
- **Client** (`src/client`): `splash.html` is the lightweight preview shown in the feed. `game.html` is the expanded view that loads Unity.
- **Server** (`src/server`): a Hono + tRPC backend running on Devvit, with access to Redis and the Reddit API.

**Staging subreddit:** [r/slotter_mage_dev](https://www.reddit.com/r/slotter_mage_dev)

## Requirements

- Node.js 24 or later
- A Reddit account that is a moderator of r/slotter_mage_dev
- Logged in to the Devvit CLI: `npm run login`

## Updating the game build

1. In Unity, set **Player Settings → Publishing Settings** to:
   - Compression Format: **Gzip**
   - Decompression Fallback: **On**
   - Name Files As Hashes: **Off**
   - Development Build: **Off** (turn it on only when debugging)
2. If Addressables or Localization content changed, rebuild it: **Addressables Groups → Build → New Build**.
3. Build to a folder named `build`. Unity names the files after the folder, and the app expects `build.*`.
4. Import the build into this repo:

   ```bash
   npm run unity:import                          # reads from ~/Projects/SlotterMage/build
   npm run unity:import -- /path/to/unity/build  # or pass a different folder
   ```

   This copies the data and wasm files and decompresses the framework file. It also patches Unity's loader so it runs under Devvit's Content Security Policy, which blocks `blob:` scripts and workers. Always import all four files from the same build: the framework file has to match the wasm it was built with.

5. Commit the updated files in `public/game/`.

## Testing on staging

```bash
npm run dev
```

This builds the app, uploads a playtest version, and installs it on [r/slotter_mage_dev](https://www.reddit.com/r/slotter_mage_dev). It rebuilds whenever you save a change. Then, on the subreddit:

1. Open the subreddit menu (**⋯**) → **Create a new post** to post the game. Only moderators see this option.
2. Open the post and click through to the game view.
3. Check the browser console for errors from `build.loader.js`.

## Deploying

```bash
npm run deploy   # type-check, lint, then upload a new app version
npm run launch   # deploy, then submit the app for Reddit's review
```

`deploy` uploads a new version for installed subreddits, such as staging. `launch` submits the app for Reddit's review, which it has to pass before it can be listed publicly.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Playtest on r/slotter_mage_dev, rebuilding on every change |
| `npm run build` | Build the client and server into `dist/` |
| `npm run unity:import [dir]` | Import a Unity Web build into `public/game/` |
| `npm run unity:patch [file]` | Re-apply only the loader patch (runs automatically during import) |
| `npm run deploy` | Type-check, lint, and upload a new version |
| `npm run launch` | Deploy and submit for review |
| `npm run login` | Log the Devvit CLI in to Reddit |
| `npm run test:types` | Type-check |
| `npm run test:unit` | Run unit tests |
| `npm run lint` | Lint `src/` |

## Unity ↔ Host Communication Contract

The web client (`src/client`) and Unity WebGL build (`SlotterMage.Reddit`) communicate over two channels. All JSON payloads use **camelCase** keys (required by Unity's case-sensitive `JsonUtility`) and match the TypeScript types in `src/shared/api.ts`.

### Target GameObject

- **Target:** `DevvitBridge` (`UNITY_GAME_OBJECT` in `src/client/hooks/useUnity.ts`)

### Unity → Host (`window.devvitBridge.send(eventName, jsonPayload)`)

Invoked from Unity via `SlotterMageBridge.jslib` (`SlotterMageBridge_SendEvent`) and dispatched in `src/client/bridge.ts`.

| Event | JSON Payload | Description |
| --- | --- | --- |
| `ready` | `{ "bossId": string, "maxHp": number, "maxShield": number, "startingShield": number }` | Sent once Unity has initialized and subscribed to bridge events. Seeds a fresh raid with the game-declared boss ID and starting stats if not yet seeded, and triggers the host to deliver `SetPlayerProfile` followed by `BeginRun`. |
| `runFinished` | `{ "runId": string, "damage": number, "shieldDamage": number, "outcome": "player-dead" \| "enemy-dead" \| "turn-limit", "startHand": string[], "bonusHand": string[] }` | Sent when an encounter ends. `damage` and `shieldDamage` are non-negative deltas dealt to the boss during the run. |
| `exitRequested` | `{ "runId": string, "damage": number, "shieldDamage": number, "outcome": "player-dead" \| "enemy-dead" \| "turn-limit" }` | Sent when the player leaves the run-end screen. The host closes the Unity view and renders the results. |

### Host → Unity (`unityInstance.SendMessage('DevvitBridge', method, arg)`)

Invoked from `src/client/hooks/useGameApi.ts` via `useUnity().sendMessage`.

| Method | Argument | Description |
| --- | --- | --- |
| `SetPlayerProfile` | JSON: `{ "username": string, "snoovatar": string, "maxTurns": number }` | Delivered after both `/api/init` and Unity `ready` resolve, always before `BeginRun`. Updates player name, avatar texture, and turn limit. |
| `BeginRun` | JSON: `{ "runId": string, "bossId": string, "currentHp": number, "currentShield": number, "startHand": string[], "bonusHand": string[], "streak": number }` | Starts the encounter with server-tracked boss HP/shield, persisted hands, and player streak. |
| `RunResult` | JSON: `{ "runId": string, "status": "recorded" \| "duplicate" \| "raid-closed", "bestDamage": number, "currentHp": number, "currentShield": number, "streak": number, "totalDamage": number }` | Server response to `runFinished` (`/api/runs/finish`). `streak` and `totalDamage` are the player's post-run progress for the results screen. |
| `ShowToast` | Plain string `message` (not JSON) | Realtime broadcast notifications (e.g., boss defeated by the community). |

### Lifecycle Sequence

1. Host installs `window.devvitBridge.send` at module load (`src/client/bridge.ts`) and fetches `GET /api/init`.
2. Unity boots `BossScene`, `RedditGameManager` subscribes to `DevvitBridge` in `Awake`, and sends `ready` in `Start`.
3. Once both `/api/init` and `ready` are available, host sends `SetPlayerProfile`, calls `POST /api/runs/start`, and sends `BeginRun`.
4. Player plays the encounter. On completion, Unity sends `runFinished`.
5. Host calls `POST /api/runs/finish` and sends `RunResult`.
6. When the player exits the run-end screen, Unity sends `exitRequested`. The host awaits the finish request, quits the Unity instance, and renders the results from the response.
7. Realtime boss-defeat broadcasts arrive asynchronously at any time via `ShowToast`.

