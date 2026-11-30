# TaskLight — judge's guide

TaskLight is a shared swarm control plane and live task wall: any MCP-capable harness plans through
an MCP server into a room log, and the hosted Wall paints that plan, its tasks and microtasks,
memory and agent liveness as the agents work. The operator sees agent identity, harness, current
work, state, dependencies and progress, while terminals and human conversations stay in the harness.

Hosted Wall: https://tasklight-d59f6.web.app · Source: https://github.com/oguirado/TaskLight (AGPL-3.0-only)

## See it in 1 minute

- **Fastest.** Open the share link the team provides (it carries a 20-character id, `?share=<id>`).
  It paints one live room read-only, with no extension, no bridge and no install.
- **Or locally.** `node tools/demo/run_demo.mjs` runs the wall path without a Firebase project.

## Run it yourself

1. Open this folder in your AI assistant and say `Set up TaskLight for me`. It follows `AGENTS.md`
   and `docs/SETUP_WITH_AI.md`: install dependencies, build the extension, configure MCP, start the
   wall, then walk you through the browser clicks.
2. Drive a room: `node tools/demo/live_room_run.mjs --room tasklight-live`. Planner, builder and
   reviewer go through 35 real MCP calls.
3. Then sign in with Google in a second browser: the Wall lists your rooms from Firestore and paints
   the same room live.

## What to look for

- **Live plan.** One muted status line ("Bridge connected · Workspace: tasklight-live"), a plan card with a
  progress bar (75%), phase chips with the current one highlighted, and tasks grouped by phase.
- **Agents.** A strip of three agents with harness, current work and liveness — planner,
  builder, reviewer in one room.
- **Progress states.** Tasks completing, blocked states, and an ADMIT verdict on a reviewed task.
- **Memory.** Architecture, Decisions and Constraints with revision, author and time, plus a
  History disclosure.
- **Share link.** Create it in the sidebar, copy it, open it in a private window: a read-only banner,
  the same plan and agents painting in under a second, no write controls. Press **Stop sharing** and
  that link reports "This share link was stopped by its owner."
- **Privacy.** A room on the `ONLY_ON_DEVICE` floor is never written to the cloud. Evidence file paths never leave the device either — the
  cloud copy keeps only an evidence count.

## How it uses Firebase

- **Hosting** serves the Wall.
- **Auth** with Google sign-in: a signed-in page lists your rooms from `workspaces/{uid}/rooms` and
  paints them from Firestore. Only whoever produces events needs the extension and the local bridge.
- **Firestore** holds `workspaces/{uid}/rooms/{room}/events` and `shares/{shareId}/events`. The Wall
  mirrors every event it accepts, batching whole documents into atomic writes, so a replayed id is
  harmless and an event document is always complete.
- **Security rules** are exercised against the emulator before every change: `npm run test:rules`.
  Local builds point at the emulators through `VITE_FIRESTORE_EMULATOR` and `VITE_AUTH_EMULATOR`,
  both read at build time.
- **Shape of the path.** harness → MCP room tools → native bridge → extension → Wall page → Firestore.
  The reader feeds the same ingestion code as the extension, so the two transports cannot disagree.
