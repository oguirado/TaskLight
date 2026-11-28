"""Frozen entry point for the packaged TaskLight CLI.

Routes subcommands across the four python entry points a checkout exposes:

- `post`, `read`, `wait`, `status`, `export`, `tools`, `call`, `run`, `wave`,
  `open` and the default help go to `bridge.room.__main__` (the room CLI,
  `python3 -m bridge.room`).
- `extension-id`, `build-extension`, `mcp-config`, `doctor` and `wall` go to
  `bridge.tasklight_setup` (the desktop setup CLI).
- `mcp-serve` runs the stdio MCP server (`bridge.room.mcp`).
- `host` runs the browser native messaging host (`bridge.wall`, the
  `python3 -m bridge.wall host` semantics).

The packaged binary is started as `tasklight <verb> ...`; a checkout can run
this module directly with `python3 tools/tasklight_entry.py <verb> ...`.
"""
import os
import sys

_SETUP_VERBS = ("extension-id", "build-extension", "mcp-config", "doctor", "wall")


def _bootstrap_path():
    if getattr(sys, "frozen", False):
        return
    here = os.path.dirname(os.path.abspath(__file__))
    repo_root = os.path.dirname(here)
    sys.path[:] = [path for path in sys.path if path != repo_root]
    sys.path.insert(0, repo_root)


def main():
    _bootstrap_path()
    argv = sys.argv[1:]
    verb = argv[0] if argv else ""
    if verb == "mcp-serve":
        from bridge.room.mcp import main as mcp_main
        return mcp_main()
    if verb == "host":
        from bridge.wall.__main__ import main as wall_main
        return wall_main(["host"] + argv[1:])
    if verb in _SETUP_VERBS:
        from bridge import tasklight_setup
        return tasklight_setup.main(argv)
    from bridge.room.__main__ import main as room_main
    return room_main(argv)


if __name__ == "__main__":
    sys.exit(main())
