# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for the single-file TaskLight CLI binary.

Build from a checkout with tools/build_binary.sh, or directly:

    python3 -m PyInstaller --noconfirm --distpath dist \
        --workpath build/pyinstaller tools/tasklight.spec

The binary routes the room CLI verbs, the desktop setup verbs, the stdio
MCP server (`mcp-serve`) and the browser native messaging host (`host`).
`templates`, `extension` (manifests), `schemas` and `README.md` ride along
as bundle data so verbs that read checkout files keep working outside the
checkout: the frozen `_repo_root()` resolves to the bundle directory.
"""
import os

ROOT = os.path.dirname(SPECPATH)


def _bridge_submodules():
    """List bridge.* module names from the tree without importing them.

    `bridge` is a namespace package and several bridge modules are only
    imported dynamically (importlib.import_module over name lists), so the
    static analysis needs the full module list spelled out here.
    """
    modules = []
    base = os.path.join(ROOT, "bridge")
    for current, dirs, files in os.walk(base):
        dirs[:] = sorted(d for d in dirs if d != "__pycache__")
        rel = os.path.relpath(current, base)
        parts = [] if rel == "." else rel.split(os.sep)
        for filename in sorted(files):
            if filename == "__init__.py" and parts:
                modules.append(".".join(["bridge"] + parts))
            elif filename.endswith(".py"):
                modules.append(".".join(["bridge"] + parts + [filename[:-3]]))
    return modules


datas = [
    (os.path.join(ROOT, "templates"), "templates"),
    (os.path.join(ROOT, "extension"), "extension"),
    (os.path.join(ROOT, "schemas"), "schemas"),
    (os.path.join(ROOT, "README.md"), "."),
]

hiddenimports = _bridge_submodules() + [
    # Imported dynamically with importlib.import_module and invisible to the
    # static analysis: the extension seam modules and the stdlib fcntl lock
    # backend selected at runtime.
    "bridge.room.ext.events", "bridge.room.ext.activity", "bridge.room.ext.export",
    "bridge.room.ext.send", "bridge.room.ext.lifecycle", "bridge.room.ext.acquire",
    "bridge.room.ext.orchestrator_snapshot", "bridge.room.ext.waiter",
    "bridge.room.ext.decision", "bridge.room.ext.artifact", "bridge.room.ext.pipeline",
    "bridge.wall.emit", "bridge.wall.native_host", "bridge.wall.observers",
    "bridge.wall.room_relay", "bridge.wall.model_relay",
    "bridge.room.ext.supervise", "bridge.room.ext.wave",
    "fcntl",
]

a = Analysis(
    [os.path.join(ROOT, "tools", "tasklight_entry.py")],
    pathex=[ROOT],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="tasklight",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
