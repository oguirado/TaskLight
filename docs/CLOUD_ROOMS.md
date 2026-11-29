# Cloud rooms

TaskLight rooms normally live in a local `events.jsonl` and reach the Wall through the native
host and the browser extension. Cloud rooms keep that path as it is and add one optional hop:
the Wall also writes the events it accepts to your own Firebase account, so the same room
appears in any browser where you sign in with Google. A share link makes a single room
readable, read-only, by anyone holding the link.

The data contract is `src/cloud/types.ts`.

## What it does

```
harness (Claude Code, Codex, Gemini CLI, Antigravity, any MCP client)
  -> TaskLight MCP room tools
  -> local bridge (native host)
  -> extension (service worker)
  -> Wall page -> RoomMirror -> Firestore
```

- **Extension path.** The bridge reads the room and relays events to the extension, which hands
  them to the page. The page keeps its in-memory history and, for every event the store accepts,
  calls `RoomMirror.push(event, floor)`. The mirror batches writes into
  `workspaces/{uid}/rooms/{room}/events/{eventId}`.
- **Reader path.** A signed-in page without the extension starts `RoomReader`, which listens to
  the same collections and feeds the same ingestion code through `RoomReaderSink`, shaped like
  the extension link (`onRooms`, `onEvent`). Readers get events in `lamport` order, each id once.
- **Second browser.** Sign in with Google anywhere: the Wall lists your rooms from
  `workspaces/{uid}/rooms` and paints them from the store. Only whoever produces events needs
  the extension and the local bridge running.
- **Shares.** `RoomMirror.setShare(room, shareId)` starts mirroring one room into
  `shares/{shareId}/events` and back-fills from the history it was given; `setShare(room, null)`
  stops it. `RoomReader.startShare(shareId)` reads a share and needs no ownership.

## Privacy

- **Floors.** A room on the `ONLY_ON_DEVICE` floor is never written: the mirror drops each event
  and counts it in `stats().skippedPrivate`. `PREFER_ON_DEVICE` rooms are mirrored.
- **Evidence paths stay local.** Evidence file paths are removed before a write; only
  `evidence_count` is stored.
- **Text is capped, not rejected.** Long text is truncated by the sanitizer and the event still
  lands. Same for agent names and `op` payloads (see the limits table).
- **Shares end at once.** A share document carries `revoked`. Set it and every reader of that
  share loses access immediately.
- **Auth changes.** `RoomMirror.setUid(null)` stops writing and keeps the pending queue;
  `setUid(uid)` resumes from it.

## Data layout

Path strings are formed only in `cloudPaths` (`src/cloud/types.ts`); no other module builds
them by hand.

| Path | Document | Holds |
| --- | --- | --- |
| `workspaces/{uid}/rooms/{room}` | `CloudRoomDoc` | `room`, `floor` (`PREFER_ON_DEVICE`), `last_lamport`, `updated_at` (epoch ms) |
| `workspaces/{uid}/rooms/{room}/events/{eventId}` | `CloudEventDoc` | `id`, `lamport`, `ts`, `room`, `agent`, `act`, `text`, optional `re`, `to`, `evidence_count`, `plan`, `step`, `op` |
| `workspaces/{uid}/rooms` | collection | the room docs of the signed-in user; `RoomReader.startWorkspace` listens here |
| `shares/{shareId}` | `CloudShareDoc` | `owner_uid`, `room`, `created_at` (epoch ms), `revoked` |
| `shares/{shareId}/events/{eventId}` | `CloudEventDoc` | the public copy of one room's events |

Ids are checked by shape: `EVENT_ID_RE` (`[A-Za-z0-9_-]`, 1 to 64 chars), `ROOM_RE`
(`[a-z0-9][a-z0-9-]`, 1 to 64 chars), `SHARE_ID_RE` (20 alphanumerics).

## How to try it

1. Produce events. With the extension installed and the bridge running, drive TaskLight from any
   harness, or run the demo room:
   `node tools/demo/live_room_run.mjs --room tasklight-live`
2. Read them elsewhere. Open the hosted Wall in another browser and sign in with Google. The room
   appears in the room list and updates live.
3. Share it. In the Wall sidebar, create a share link for the room, copy it, and open it in a
   private window. It reads the room and cannot write to it.

## Local development

Point the build at the Firebase emulators. Both values are read at build time:

```sh
VITE_FIRESTORE_EMULATOR=127.0.0.1:8187 VITE_AUTH_EMULATOR=127.0.0.1:9099 npm run build
```

Firestore rules are covered by `npm run test:rules`. Mirror and reader logic run against fakes
of `FirestoreRoomPort` (`commit`, `listenOrdered`, `listenDocs`, `getDoc`), so most of it can be
tested without a project.

## Limits

From `CLOUD_LIMITS`:

| Limit | Value | Meaning |
| --- | --- | --- |
| `textChars` | 4000 | event `text`, truncated on write |
| `agentChars` | 128 | `agent` name |
| `idChars` | 64 | event id |
| `planSteps` | 64 | steps kept from a plan |
| `stepTextChars` | 500 | one step's text |
| `opBytes` | 60000 | `JSON.stringify(op).length`; plan-open ops carry whole plans |
| `batchMax` | 100 | writes per batch commit |
| `queueMax` | 2000 | pending events kept in memory; older ones are dropped and counted in `stats().dropped` |
| `flushMs` | 750 | debounce between batch commits |
| `retryMaxMs` | 30000 | ceiling for retry backoff |

## Contributor notes

- `push` never throws: failures surface in `stats().lastError` and stay in the queue. The queue is
  capped at `queueMax`, oldest first.
- `flush()` commits what is queued and resolves when the batch lands; `dispose()` stops timers.
- `CloudSourceState` is `idle | loading | live (rooms[]) | error (code)`; the Wall maps it, plus
  `RoomSource`, to the sentence that explains where rooms come from.
- `commit` writes whole documents (set without merge) in atomic batches, which is why an event
  document is always complete and a replayed id is harmless.
