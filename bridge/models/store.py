"""Endpoint/key store under <home>/models/. No network imports here (all network code is transport.py).

load(home) -> {"endpoints": [E...], "keys": {id: key}, "refused": bool}   (refused => both empty)
save_endpoints(home, endpoints)   -> None; raises ValueError on an invalid endpoint list
set_key(home, endpoint_id, key)   -> None; key None clears; unknown id -> KeyError
remove(home, endpoint_id)         -> None; also drops the key; unknown id -> KeyError
validate_endpoint(e)              -> None; raises ValueError
store_dir(home) -> str            (<home>/models)

Private directory and files (0700/0600 on POSIX, owner-only ACL on Windows),
owned by the current user, with links refused. Any defect refuses the whole store
(including an unpaired surrogate in any endpoint string: the relay then serves no endpoint and model_hello is empty).
Writes: O_CREAT|O_EXCL|O_NOFOLLOW temp file + fsync + os.replace.
"""
import errno
import json
import os
import secrets
import stat

from bridge.ctx.paths import windows_directory, windows_realpath

from . import _windows_acl
from . import ID_RE, KIND_LOCAL, KIND_REMOTE, KINDS, MAX_ENDPOINTS, MAX_STORE_BYTES
from .common import parse_base_url

ENDPOINTS_FILE = "endpoints.json"
KEYS_FILE = "keys.json"
STORE_VERSION = 1

_REQUIRED = ("id", "kind", "label", "base_url", "model", "allow_private", "enabled")
_ALLOWED = set(_REQUIRED) | {"rung"}
_MAX_KEY_LEN = 4096


class _Refused(Exception):
    pass


def store_dir(home):
    return os.path.join(os.fspath(home), "models")


def _has_surrogate(s):
    return any(0xD800 <= ord(c) <= 0xDFFF for c in s)


def validate_endpoint(e):
    if not isinstance(e, dict):
        raise ValueError("endpoint")
    keys = set(e.keys())
    if not keys <= _ALLOWED or not set(_REQUIRED) <= keys:
        raise ValueError("endpoint keys")
    for k in ("id", "kind", "label", "base_url", "model"):
        if isinstance(e[k], str) and _has_surrogate(e[k]):   # not UTF-8 encodable: never stored or served
            raise ValueError(k)
    i = e["id"]
    if not isinstance(i, str) or not ID_RE.fullmatch(i):
        raise ValueError("id")
    if e["kind"] not in KINDS or not isinstance(e["kind"], str):
        raise ValueError("kind")
    if not isinstance(e["label"], str) or len(e["label"]) > 64:
        raise ValueError("label")
    if not isinstance(e["model"], str) or not (1 <= len(e["model"]) <= 128):
        raise ValueError("model")
    for b in ("allow_private", "enabled"):
        if type(e[b]) is not bool:
            raise ValueError(b)
    if "rung" in e and (type(e["rung"]) is not int or e["rung"] not in (1, 2, 3)):
        raise ValueError("rung")
    scheme, _h, _p, _path = parse_base_url(e["base_url"])
    if e["kind"] == KIND_REMOTE:
        if scheme != "https":
            raise ValueError("remote endpoints are https only")
        if e["allow_private"]:
            raise ValueError("remote endpoints never allow private")
    elif e["kind"] == KIND_LOCAL and scheme not in ("http", "https"):
        raise ValueError("base_url")


def _validate_key(key):
    if not isinstance(key, str) or not (1 <= len(key) <= _MAX_KEY_LEN):
        raise ValueError("key")
    if any(ord(c) < 0x21 or ord(c) == 0x7F for c in key):
        raise ValueError("key")


def _validate_list(endpoints):
    if not isinstance(endpoints, list) or len(endpoints) > MAX_ENDPOINTS:
        raise ValueError("endpoints")
    seen = set()
    for e in endpoints:
        validate_endpoint(e)
        if e["id"] in seen:
            raise ValueError("duplicate id")
        seen.add(e["id"])


def _mode_ok(st):
    uid = getattr(os, "getuid", None)
    return (callable(uid) and getattr(st, "st_uid", None) == uid()
            and not (st.st_mode & 0o077))


def _private_store_supported():
    if os.name == "nt":
        return _windows_acl.available()
    return (os.name == "posix" and callable(getattr(os, "getuid", None))
            and all(hasattr(os, name) for name in
                    ("O_DIRECTORY", "O_NOFOLLOW", "O_NONBLOCK", "O_CLOEXEC", "fchmod")))


_PRIVATE_STORE_UNAVAILABLE = "cannot verify private model store ownership and permissions on this platform"


def _dir_ok(st):
    return stat.S_ISDIR(st.st_mode) and _mode_ok(st)


def _open_dir(d):
    """lstat + O_NOFOLLOW open + fstat. Returns fd, None when absent; raises _Refused."""
    try:
        st = os.lstat(d)
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError:
        raise _Refused()
    if not _dir_ok(st):
        raise _Refused()
    try:
        fd = os.open(d, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        raise _Refused()
    try:
        if not _dir_ok(os.fstat(fd)):
            raise _Refused()
    except BaseException:
        os.close(fd)
        raise
    return fd


def _read(dfd, name):
    """Bytes of a checked regular file, None when absent; raises _Refused."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dfd)
    except FileNotFoundError:
        return None
    except OSError:
        raise _Refused()
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or not _mode_ok(st) or st.st_size > MAX_STORE_BYTES:
            raise _Refused()
        chunks, total = [], 0
        while True:
            b = os.read(fd, 65536)
            if not b:
                break
            total += len(b)
            if total > MAX_STORE_BYTES:
                raise _Refused()
            chunks.append(b)
        return b"".join(chunks)
    except OSError:
        raise _Refused()
    finally:
        os.close(fd)


def _parse(raw, field):
    obj = json.loads(raw.decode("utf-8"))
    if not isinstance(obj, dict) or set(obj.keys()) != {"v", field}:
        raise ValueError("shape")
    if type(obj["v"]) is not int or obj["v"] != STORE_VERSION:
        raise ValueError("version")
    return obj[field]


def _load_strict(home):
    """Returns (endpoints, keys, existed). Raises _Refused on any defect."""
    if not _private_store_supported():
        raise _Refused(_PRIVATE_STORE_UNAVAILABLE)
    if os.name == "nt":
        return _load_windows(home)
    dfd = _open_dir(store_dir(home))
    if dfd is None:
        return [], {}, False
    try:
        eraw = _read(dfd, ENDPOINTS_FILE)
        kraw = _read(dfd, KEYS_FILE)
    finally:
        os.close(dfd)
    return _parse_records(eraw, kraw)


def _parse_records(eraw, kraw):
    try:
        endpoints = [] if eraw is None else _parse(eraw, "endpoints")
        _validate_list(endpoints)
        keys = {} if kraw is None else _parse(kraw, "keys")
        if not isinstance(keys, dict):
            raise ValueError("keys")
        for k, v in keys.items():
            if not isinstance(k, str) or not ID_RE.fullmatch(k):
                raise ValueError("key id")
            _validate_key(v)
    except (ValueError, KeyError, TypeError, RecursionError, MemoryError):   # deep nesting refuses the store
        raise _Refused() from None
    ids = {e["id"] for e in endpoints}
    keys = {k: v for k, v in keys.items() if k in ids}
    return endpoints, keys, True


def load(home):
    try:
        endpoints, keys, _ = _load_strict(home)
    except _Refused:
        return {"endpoints": [], "keys": {}, "refused": True}
    return {"endpoints": endpoints, "keys": keys, "refused": False}


# ---------------------------------------------------------------- writes
def _ensure_dir(home):
    if not _private_store_supported():
        raise ValueError(_PRIVATE_STORE_UNAVAILABLE)
    d = store_dir(home)
    try:
        os.lstat(d)
    except FileNotFoundError:
        os.makedirs(os.fspath(home), mode=0o700, exist_ok=True)
        try:
            os.mkdir(d, 0o700)
        except FileExistsError:
            pass
        else:
            os.chmod(d, 0o700, follow_symlinks=False)
    try:
        fd = _open_dir(d)
    except _Refused:
        raise ValueError("models directory refused (mode, owner or symlink)") from None
    if fd is None:
        raise OSError("models directory missing")
    return fd


def _write(home, name, obj):
    data = json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(data) > MAX_STORE_BYTES:
        raise ValueError("store too large")
    if os.name == "nt":
        if not _private_store_supported():
            raise ValueError(_PRIVATE_STORE_UNAVAILABLE)
        if os.path.lexists(home) and not os.path.isdir(home):
            # A CW_HOME that exists as a non-directory is an I/O failure (the
            # POSIX path raises NotADirectoryError from _ensure_dir here), not
            # a store-defect refusal: the store cannot exist beneath it.
            raise NotADirectoryError(errno.ENOTDIR, "CW_HOME is not a directory")
        _write_windows(home, name, data)
        return
    dfd = _ensure_dir(home)
    tmp = ".%s.%s.tmp" % (name, secrets.token_hex(8))
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dfd)
        try:
            os.fchmod(fd, 0o600)
            view = memoryview(data)
            while view:
                n = os.write(fd, view)
                view = view[n:]
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp, name, src_dir_fd=dfd, dst_dir_fd=dfd)
        tmp = None
        try:
            os.fsync(dfd)
        except OSError:
            pass
    finally:
        if tmp is not None:
            try:
                os.unlink(tmp, dir_fd=dfd)
            except OSError:
                pass
        os.close(dfd)


def _load_windows(home):
    try:
        directory = store_dir(windows_realpath(home))
        with windows_directory(directory) as root:
            permissions = _windows_acl.PrivatePermissions()
            permissions.verify_directory(root.path)
            endpoints = _read_windows(root, ENDPOINTS_FILE, permissions)
            keys = _read_windows(root, KEYS_FILE, permissions)
    except (FileNotFoundError, NotADirectoryError):
        # Absent store: nothing to read, no policy verdict. A missing store
        # directory is "not created yet"; a non-directory ancestor (CW_HOME
        # itself is a file) means the store cannot exist there at all. The
        # POSIX load path reports both as absent, so the write path raises
        # the honest I/O error instead of a policy refusal.
        return [], {}, False
    except OSError:
        raise _Refused() from None
    return _parse_records(endpoints, keys)


def _read_windows(root, name, permissions):
    try:
        fd = root.open_file(name)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as stream:
        permissions.verify_file(fd)
        raw = stream.read(MAX_STORE_BYTES + 1)
        if len(raw) > MAX_STORE_BYTES:
            raise _Refused()
        return raw


def _write_windows(home, name, data):
    try:
        permissions = _windows_acl.PrivatePermissions()
        with windows_directory(windows_realpath(home), create=permissions.create_directory) as parent:
            directory = parent.entry("models")
            try:
                permissions.create_directory(directory)
            except FileExistsError:
                pass
            with parent.subdir("models") as root:
                permissions.verify_directory(root.path)
                _read_windows(root, name, permissions)
                tmp = root.entry(".%s.%s.tmp" % (name, secrets.token_hex(8)))
                fd = permissions.create_file(tmp)
                try:
                    with os.fdopen(fd, "wb") as output:
                        output.write(data)
                        output.flush()
                        os.fsync(output.fileno())
                    os.replace(tmp, root.entry(name))
                finally:
                    try:
                        os.unlink(tmp)
                    except FileNotFoundError:
                        pass
    except (OSError, _Refused):
        raise ValueError("store refused (endpoints.json/keys.json mode, owner, type or content)") from None


def _current(home):
    try:
        return _load_strict(home)
    except _Refused as exc:
        raise ValueError(str(exc) or
                         "store refused (endpoints.json/keys.json mode, owner, type or content)") from None


def save_endpoints(home, endpoints):
    _validate_list(endpoints)
    _write(home, ENDPOINTS_FILE, {"v": STORE_VERSION, "endpoints": [dict(e) for e in endpoints]})


def set_key(home, endpoint_id, key):
    endpoints, keys, _ = _current(home)
    if endpoint_id not in {e["id"] for e in endpoints}:
        raise KeyError(endpoint_id)
    keys = dict(keys)
    if key is None:
        keys.pop(endpoint_id, None)
    else:
        _validate_key(key)
        keys[endpoint_id] = key
    _write(home, KEYS_FILE, {"v": STORE_VERSION, "keys": keys})


def remove(home, endpoint_id):
    endpoints, keys, _ = _current(home)
    if endpoint_id not in {e["id"] for e in endpoints}:
        raise KeyError(endpoint_id)
    save_endpoints(home, [e for e in endpoints if e["id"] != endpoint_id])
    if endpoint_id in keys:
        keys = {k: v for k, v in keys.items() if k != endpoint_id}
        _write(home, KEYS_FILE, {"v": STORE_VERSION, "keys": keys})
