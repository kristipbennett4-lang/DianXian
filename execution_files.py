"""Private, copy-on-write project snapshots and guarded file delivery on macOS.

Never give a tool a writable path into the original project. File identity at
snapshot time determines whether a result may be installed. A sibling, editor
or the original Codex turn can invalidate the snapshot at any time.
"""
from contextlib import contextmanager
import ctypes
import errno
import json
import os
from pathlib import Path
import shutil
import stat
from threading import Lock
from uuid import uuid4

_install = Lock()
_libc = ctypes.CDLL(None, use_errno=True)
_SWAP, _EXCL = 2, 4
_DIR = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
_FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
IGNORE = {'__pycache__', '.git', '.hg', '.svn', '.codex', '.agents', '.aws',
          '.ssh', '.gnupg', '.venv', '.cache', '.local', '.pytest_cache',
          '.mypy_cache', '.DS_Store', '.next', '.nuxt', '.turbo', '.gradle',
          '.idea', '.vscode', 'DerivedData', '.npm', '.yarn', '.pnpm-store',
          '.tox', '.direnv', '.devcontainer', '.terraform', '.husky', '.swiftpm',
          '.build', '.Trash', '.Spotlight-V100', '.Trashes', '.fseventsd'}
SENSITIVE = {'id_rsa', 'id_ecdsa', 'id_ed25519', 'credentials.json',
             'auth.json', 'secrets.json', '.netrc', '.npmrc', '.pypirc'}
_ignored = {name.casefold() for name in IGNORE | SENSITIVE}
ALLOWED_DOTFILES = {'.gitignore', '.gitattributes', '.dockerignore', '.editorconfig',
                    '.prettierignore', '.eslintignore', '.prettierrc', '.eslintrc.json'}


def skip(name):
    value = name.casefold()
    return (value in _ignored or value.startswith('._') or
            value.startswith('.') and value not in ALLOWED_DOTFILES or
            value.endswith(('.app', '.app.backup', '.key', '.pem', '.p12', '.pfx',
                            '.keychain-db', '.pyc', '.swp', '.sock', '.lock-journal',
                            '-wal', '-shm', '.env')) or '\n' in name or '\r' in name or
            any(0xd800 <= ord(c) <= 0xdfff for c in name))


def identity(s):
    return (s.st_dev, s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns, s.st_ctime_ns)


def _regular(s):
    return stat.S_ISREG(s.st_mode) and s.st_nlink == 1


def _check(code):
    if code:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))


@contextmanager
def opened(parent, name, flags):
    fd = os.open(name, flags, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def clone(src, target, name):
    """Copy by file descriptor. The fallback never replaces an existing file."""
    if hasattr(_libc, 'fclonefileat'):
        if not _libc.fclonefileat(src, target, os.fsencode(name), 0):
            return True
        if ctypes.get_errno() not in (errno.EXDEV, errno.ENOTSUP, errno.EINVAL, errno.EPERM):
            _check(-1)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    with os.fdopen(os.open(name, flags, 0o600, dir_fd=target), 'wb') as dest:
        with os.fdopen(os.dup(src), 'rb') as source:
            shutil.copyfileobj(source, dest, 1024 * 1024)
        os.fchmod(dest.fileno(), os.fstat(src).st_mode & 0o777)
    return False


def _mkdir(parent, name):
    try:
        os.mkdir(name, 0o700, dir_fd=parent)
    except FileExistsError:
        pass
    return os.open(name, _DIR, dir_fd=parent)


@contextmanager
def parent_of(fd, relative, create=False, directories=None):
    if relative.is_absolute() or '..' in relative.parts or not relative.name or any(map(skip, relative.parts)):
        raise ValueError('分支文件路径不可用。')
    here = os.dup(fd)
    try:
        prefix = Path()
        for part in relative.parts[:-1]:
            prefix /= part
            expected = directories.get(prefix) if directories is not None else None
            try:
                child = _mkdir(here, part) if create and not expected else os.open(part, _DIR, dir_fd=here)
            except FileNotFoundError:
                if expected:
                    raise OSError(errno.ESTALE, '原目录已删除。')
                raise
            os.close(here)
            here = child
            if expected and identity(os.fstat(here))[:2] != expected:
                raise OSError(errno.ESTALE, '原目录已更换。')
        yield here
    finally:
        os.close(here)


def _state(fd, relative, directories):
    try:
        with parent_of(fd, relative, directories=directories) as folder:
            s = os.stat(relative.name, dir_fd=folder, follow_symlinks=False)
            return identity(s) if _regular(s) else False
    except FileNotFoundError:
        return None
    except OSError:
        return False


def _exchange(folder, staged, target, how):
    _check(_libc.renameatx_np(folder, os.fsencode(staged), folder, os.fsencode(target), how))


def _put(src, dest, relative, expected, directories):
    # Use renameatx_np, so a newly created file can never be overwritten.
    # On replacement keep the displaced inode until its identity is checked.
    name = relative.name
    temp = '.point-' + uuid4().hex
    with parent_of(src, relative) as inbox, parent_of(dest, relative, True, directories) as folder:
        with opened(inbox, name, _FILE) as source:
            s = os.fstat(source)
            if not _regular(s):
                raise ValueError('文件类型已改变。')
            clone(source, folder, temp)
        keep = False
        try:
            with opened(folder, temp, _FILE) as staged:
                os.fchmod(staged, (expected[2] if expected else s.st_mode) & 0o777)
                installed = identity(os.fstat(staged))
                if expected is None:
                    _exchange(folder, temp, name, _EXCL)
                    return
                current = os.stat(name, dir_fd=folder, follow_symlinks=False)
                if not _regular(current) or identity(current) != expected:
                    raise ValueError('原件有新改动。')
                _exchange(folder, temp, name, _SWAP)
                keep = True
                previous = os.stat(temp, dir_fd=folder, follow_symlinks=False)
                # Renaming itself changes ctime.
                if not _regular(previous) or identity(previous)[:-1] != expected[:-1]:
                    if identity(os.stat(name, dir_fd=folder, follow_symlinks=False))[:-1] == installed[:-1]:
                        _exchange(folder, temp, name, _SWAP)
                        keep = False
                    raise ValueError('写入时原件有新改动。')
                keep = False
        finally:
            if not keep:
                try:
                    os.unlink(temp, dir_fd=folder)
                except FileNotFoundError:
                    pass


class Snapshot:
    def __init__(self, root, folder, check):
        self.root = Path(root)
        self.folder = Path(folder)
        self.check = check
        self.work = self.folder / '项目'
        self.original = {}
        self.directories = {}
        self.copied = {}
        self.unsupported = []
        self.count = self.clones = self.bytes_copied = 0

    def create(self):
        self.work.mkdir(mode=0o700, parents=True)
        with opened(None, self.root, _DIR) as src, opened(None, self.work, _DIR) as dest:
            self.root_id = identity(os.fstat(src))[:2]
            self._snapshot(src, dest, Path())
        self.check()
        return self.work

    def _snapshot(self, src, dest, base):
        for name in os.listdir(src):
            if skip(name):
                continue
            self.count += 1
            if self.count % 128 == 1:
                self.check()
            if self.count > 250000:
                raise ValueError('项目超过 25 万项，无法建立分支副本。请用原聊天处理。')
            try:
                s = os.stat(name, dir_fd=src, follow_symlinks=False)
                if s.st_dev != self.root_id[0]:
                    continue
                if stat.S_ISDIR(s.st_mode):
                    os.mkdir(name, 0o700, dir_fd=dest)
                    with opened(src, name, _DIR) as a, opened(dest, name, _DIR) as b:
                        entry = identity(os.fstat(a))[:2]
                        if entry != identity(s)[:2]:
                            raise ValueError('项目目录已变化，请核对后重试。')
                        self.directories[base/name] = entry
                        self._snapshot(a, b, base/name)
                elif _regular(s):
                    with opened(src, name, _FILE) as source:
                        before = os.fstat(source)
                        if not _regular(before) or identity(before) != identity(s):
                            continue
                        if clone(source, dest, name):
                            self.clones += 1
                        else:
                            self.bytes_copied += s.st_size
                        copied = os.stat(name, dir_fd=dest, follow_symlinks=False)
                        if identity(os.fstat(source)) != identity(before):
                            os.unlink(name, dir_fd=dest)
                            continue
                        self.original[base/name] = identity(before)
                        self.copied[base/name] = identity(copied)
            except (FileNotFoundError, NotADirectoryError):
                # An unrelated short-lived file can vanish during the walk.
                continue

    def _scan(self, folder, base, seen, changed):
        for name in os.listdir(folder):
            self.scanned += 1
            if self.scanned % 128 == 1:
                self.check()
            if self.scanned > 250000:
                raise ValueError('分支结果超过 25 万项，未写回。')
            if skip(name):
                if (name.casefold() not in {'.point-tmp','.ds_store','__pycache__','.pytest_cache','.mypy_cache',
                          '.ruff_cache','.cache','.build','.next','.swiftpm'} and
                        not name.startswith('._') and not name.endswith(('.pyc','.swp'))):
                    self.unsupported.append(base/name)
                continue
            path = base/name
            s = os.stat(name, dir_fd=folder, follow_symlinks=False)
            if stat.S_ISDIR(s.st_mode):
                with opened(folder, name, _DIR) as child:
                    self._scan(child, path, seen, changed)
            elif _regular(s):
                seen.add(path)
                if self.copied.get(path) != identity(s):
                    changed.append(path)
            else:
                self.unsupported.append(path)

    def collect(self):
        self.scanned = 0
        changed, seen = [], set()
        self.unsupported = []
        with opened(None, self.work, _DIR) as source:
            self._scan(source, Path(), seen, changed)
        removed = sorted(set(self.original) - seen)
        return sorted(changed), removed

    def stage(self, saved):
        """Retain the complete change set before any original file is touched."""
        self.check()
        changed, removed = self.collect()
        self.check()
        result = dict(files=list(map(str, changed)), removed=list(map(str, removed)),
                      skipped=list(map(str, self.unsupported)), applied=[], before=[], conflicts=[])
        if not (changed or removed or self.unsupported):
            return result
        saved = Path(saved)
        if saved.resolve() != saved or saved.is_relative_to(self.root) or saved.is_relative_to(self.folder):
            raise ValueError('执行结果目录不独立，未写回。')
        saved.mkdir(mode=0o700, parents=True, exist_ok=False)
        result['folder'] = str(saved)
        if changed:
            (saved/'分支结果').mkdir(mode=0o700)
            with opened(None, self.work, _DIR) as src, opened(None, saved/'分支结果', _DIR) as dest:
                for path in changed:
                    self.check()
                    with parent_of(src, path) as a, parent_of(dest, path, True) as b:
                        with opened(a, path.name, _FILE) as source:
                            if not _regular(os.fstat(source)):
                                raise ValueError('分支产物发生变化，已停止写回。')
                            clone(source, b, path.name)
        self.record(result)
        return result

    @staticmethod
    def record(result):
        if 'folder' not in result:
            return
        folder = Path(result['folder'])
        temp = folder/('.receipt-'+uuid4().hex)
        temp.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
        os.replace(temp, folder/'写入记录.json')

    def deliver(self, result):
        """The install lock covers only file handoff, never model or tool calls."""
        paths = [Path(v) for v in result['files']]
        if not paths or result['removed'] or result['skipped']:
            return
        saved = Path(result['folder'])
        with _install, opened(None, self.root, _DIR) as root:
            if identity(os.fstat(root))[:2] != self.root_id:
                raise ValueError('原项目目录已更换。分支结果已单独保留。')
            conflicts = [str(p) for p in paths if _state(root, p, self.directories) != self.original.get(p)]
            if conflicts:
                result['conflicts'] = conflicts
                self.record(result)
                return
            with opened(None, saved/'分支结果', _DIR) as source:
                if any(p in self.original for p in paths):
                    (saved/'改动前').mkdir(mode=0o700)
                    with opened(None, saved/'改动前', _DIR) as backup:
                        for p in paths:
                            if p not in self.original:
                                continue
                            with parent_of(root, p, directories=self.directories) as a, parent_of(backup, p, True) as b:
                                with opened(a, p.name, _FILE) as old:
                                    if identity(os.fstat(old)) != self.original[p]:
                                        result['conflicts'] = [str(p)]
                                        self.record(result)
                                        return
                                    clone(old, b, p.name)
                                    result['before'].append(str(p))
                for p in paths:
                    try:
                        _put(source, root, p, self.original.get(p), self.directories)
                    except (OSError, ValueError):
                        result['conflicts'].append(str(p))
                        break
                    result['applied'].append(str(p))
            self.record(result)
