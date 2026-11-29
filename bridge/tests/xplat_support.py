"""Force the non-POSIX filesystem branch while running tests on POSIX."""

from contextlib import ExitStack, contextmanager
from importlib import import_module
import os
import stat
from types import SimpleNamespace
from unittest.mock import patch


class PrivatePermissionsOracle:
    """Injected stand-in for the Windows private-permissions policy.

    On POSIX hosts the simulation models the Windows owner verdict with the
    POSIX identity (st_uid against os.getuid) and the owner-only mode bits.
    On a real Windows host os.getuid does not exist and the POSIX mode bits
    are not ownership truth, so every verdict is delegated to the ACL helper
    itself: its thread-token user identity and its owner-only DACL checks
    (SE_DACL_PROTECTED plus ACEs granting access only to the owner) are
    exactly the semantics this policy models. An owner comparison alone
    cannot stand in on Windows: a loosened DACL keeps the object's owner
    unchanged, so the private-DACL half of the verdict is load-bearing."""

    def _native_permissions(self):
        if os.name != "nt":
            return None
        from bridge.models import _windows_acl

        return _windows_acl.PrivatePermissions()

    def verify_directory(self, path):
        native = self._native_permissions()
        if native is not None:
            native.verify_directory(path)
            return
        info = os.stat(path)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError

    def verify_file(self, fd):
        native = self._native_permissions()
        if native is not None:
            native.verify_file(fd)
            return
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError

    def create_directory(self, path):
        native = self._native_permissions()
        if native is not None:
            native.create_directory(path)
            return
        os.mkdir(path, 0o700)

    def create_file(self, path):
        native = self._native_permissions()
        if native is not None:
            return native.create_file(path)
        return os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)


def loosen_windows_acl(path):
    """Replace an object's DACL with a protected Everyone-allowed one (Windows).

    This is the native counterpart of chmod 0o644 on POSIX: the owner check
    still passes but the owner-only permission verification must refuse the
    object afterwards. No-op (assert-free) on other platforms."""
    if os.name != "nt":
        return
    import ctypes
    from ctypes import wintypes

    security = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)

    def bind(library, name, result, *args):
        function = getattr(library, name)
        function.restype = result
        function.argtypes = args
        return function

    from_string = bind(security, "ConvertStringSecurityDescriptorToSecurityDescriptorW",
                       wintypes.BOOL, wintypes.LPCWSTR, wintypes.DWORD,
                       ctypes.POINTER(wintypes.LPVOID), ctypes.POINTER(wintypes.DWORD))
    # ctypes.wintypes re-exports Windows-specific types only; c_void_p lives
    # in the ctypes root namespace (same as the product's _windows_acl.py).
    # pObjectName, ObjectType, SecurityInfo, psidOwner, psidGroup, pDacl, pSacl:
    # all seven parameters must be declared or ctypes refuses the extra one.
    # pDacl is bound as LPVOID: a pointer-declared parameter would pass a
    # c_void_p argument by reference (the callee gets the holder's address,
    # not the ACL address it stores), while LPVOID takes the value directly.
    set_info = bind(security, "SetNamedSecurityInfoW", wintypes.DWORD, wintypes.LPCWSTR,
                    wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID, wintypes.LPVOID,
                    wintypes.LPVOID, wintypes.LPVOID)
    # The descriptor from the string form is self-relative: its base is not an
    # ACL pointer. GetSecurityDescriptorDacl locates the embedded DACL, whose
    # address is what pDacl must carry (ERROR_INVALID_ACL otherwise).
    get_dacl = bind(security, "GetSecurityDescriptorDacl", wintypes.BOOL, wintypes.LPVOID,
                    ctypes.POINTER(wintypes.BOOL), ctypes.POINTER(ctypes.c_void_p),
                    ctypes.POINTER(wintypes.BOOL))
    local_free = bind(kernel, "LocalFree", wintypes.HANDLE, wintypes.HANDLE)
    descriptor = wintypes.LPVOID()
    # Protected DACL granting FILE_ALL_ACCESS to Everyone: the owner is
    # unchanged, so only the permission verification can refuse this object.
    if not from_string("D:P(A;;FA;;;WD)", 1, ctypes.byref(descriptor), None):
        raise OSError(ctypes.get_last_error(), "cannot build the loosened DACL")
    present, defaulted = wintypes.BOOL(), wintypes.BOOL()
    dacl = ctypes.c_void_p()
    if (not get_dacl(descriptor, ctypes.byref(present), ctypes.byref(dacl),
                     ctypes.byref(defaulted))
            or not present.value or not dacl.value):
        raise OSError(ctypes.get_last_error(), "cannot read the loosened DACL")
    try:
        # SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION
        if set_info(str(path), 1, 4 | 0x80000000, None, None, dacl, None) != 0:
            raise OSError(ctypes.get_last_error(), "cannot replace the DACL")
    finally:
        local_free(descriptor)


@contextmanager
def windows_filesystem(reparse=None, *, alias=None):
    if os.name == "nt":
        # On a real Windows host the product already takes its native path:
        # the simulation below stands in for Windows semantics that POSIX
        # lacks (directory pins via os.open, owner checks via getuid), so
        # patching here would only break the code under test. The alias and
        # reparse arguments remain meaningful only on POSIX hosts.
        yield
        return
    from bridge.ctx import paths

    open_file = os.open
    lstat = os.lstat

    def native_path(path):
        if alias is not None:
            alternate, canonical = map(os.fspath, alias)
            path = os.fspath(path)
            if path == alternate or path.startswith(alternate + os.sep):
                return canonical + path[len(alternate):]
        return path

    class WindowsPath:
        def __getattr__(self, name):
            return getattr(os.path, name)

        @staticmethod
        def realpath(path, **kwargs):
            return os.path.realpath(native_path(path), **kwargs)

    def stat_entry(path, *args, **kwargs):
        info = lstat(native_path(path), *args, **kwargs)
        if reparse is None or os.fspath(path) != os.fspath(reparse):
            return info
        return SimpleNamespace(st_mode=info.st_mode,
                               st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT)

    @contextmanager
    def pin(path, directory):
        fd = open_file(native_path(path), os.O_RDONLY)
        try:
            yield fd
        finally:
            os.close(fd)

    hidden = {"getuid", "geteuid", "O_DIRECTORY", "O_NOFOLLOW",
              "O_NONBLOCK", "O_CLOEXEC"}

    def open_without_dir_fd(path, flags, mode=0o777, *, dir_fd=None):
        if dir_fd is not None:
            raise NotImplementedError("dir_fd")
        return open_file(path, flags, mode)

    class WindowsOS:
        def __getattr__(self, name):
            if name in hidden:
                raise AttributeError(name)
            return getattr(os, name)

        name = "nt"
        path = WindowsPath()
        supports_dir_fd = frozenset()
        lstat = staticmethod(stat_entry)
        open = staticmethod(open_without_dir_fd)

    from bridge.models import _windows_acl, cli, store
    from bridge.room import family
    from bridge.room.ext import artifact, export

    with ExitStack() as stack:
        ctx_modules = tuple(import_module('bridge.ctx.' + name)
                            for name in ('census', 'find', 'state'))
        for module in (paths, *ctx_modules, cli, store, family, artifact, export):
            stack.enter_context(patch.object(module, "os", WindowsOS()))
        stack.enter_context(patch.object(paths, "_open_windows_handle", pin))
        stack.enter_context(patch.object(_windows_acl, "PrivatePermissions", PrivatePermissionsOracle))
        yield
