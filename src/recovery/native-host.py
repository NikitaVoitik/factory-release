"""Root-only, fail-closed native QA cache quarantine. No cache content is read.

The dedicated UID and unit cgroup own all task descendants. Idle admission is
checked before and after disabling future boot activation; this never stops a
unit, kills a process, resets a fence, or removes evidence. A private advisory
lock serializes recovery callers. Root administrators remain trusted.
"""

import argparse
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys
import tempfile
import uuid

CONFIG = Path("/etc/product-factory-qa/service.json")
FENCE = Path("/run/product-factory-qa/attempted")
PROC = Path("/proc")
BACKUPS = Path("/var/lib/product-factory-qa/recovery")
ROOT_UID = 0
WORKER_UID = 1001
UNIT = "product-factory-qa.service"


class Refusal(Exception):
    pass


def require(condition, category):
    if not condition:
        raise Refusal(category)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Refusal("arguments")


def canonical(value):
    p = Path(value)
    require(p.is_absolute() and str(p) == value and ".." not in p.parts,
            "unsafe-path")
    return p


def checked(path, directory=False, owners=None, private=False):
    """lstat every component; forbid symlinks even in trusted ancestors."""
    owners = {ROOT_UID} if owners is None else owners
    for parent in reversed(path.parents):
        s = parent.lstat()
        require(stat.S_ISDIR(s.st_mode), "unsafe-path")
        require(s.st_uid in owners | {0} and not s.st_mode & 0o022,
                "permissions")
    s = path.lstat()
    require(stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode),
            "unsafe-path")
    require(s.st_uid in owners and not s.st_mode & 0o022, "permissions")
    if private:
        require(stat.S_IMODE(s.st_mode) == (0o700 if directory else 0o600),
                "permissions")
    return s


def read_json(path, private=False):
    checked(path, private=private)
    require(path.stat().st_size <= 16384, "config")
    value = json.loads(path.read_text())
    require(type(value) is dict, "config")
    return value


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def systemctl(operation, *args):
    result = subprocess.run(
        ["/usr/bin/systemctl", operation, *args, UNIT],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, text=True, timeout=20, check=False,
        env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"},
    )
    # systemctl is-enabled returns nonzero for disabled units.
    require(result.returncode == 0 or (
        operation == "is-enabled" and result.returncode == 1
        and result.stdout.strip() == "disabled"), "systemd")
    return result.stdout.strip()


def idle(boot, user):
    require((PROC / "sys/kernel/random/boot_id").read_text().strip() == boot,
            "boot-mismatch")
    keys = ("LoadState", "ActiveState", "SubState", "MainPID", "ControlPID",
            "Job", "User")
    text = systemctl("show", "--no-pager", "--property=" + ",".join(keys))
    fields = dict(line.split("=", 1) for line in text.splitlines())
    require(set(fields) == set(keys), "unit-unknown")
    require(fields["LoadState"] == "loaded"
            and fields["User"] == user, "unit-unknown")
    require(fields["ActiveState"] in ("inactive", "failed")
            and fields["SubState"] in ("dead", "failed")
            and fields["MainPID"] == "0" and fields["ControlPID"] == "0"
            and fields["Job"] in ("", "0"), "host-active")
    for entry in PROC.iterdir():
        if not entry.name.isdecimal():
            continue
        # Status UIDs catch all descendants even if reparented or daemonized.
        # Cgroups additionally catch privileged unit descendants under other UIDs.
        status = (entry / "status").read_text()
        uid_lines = [line for line in status.splitlines()
                     if line.startswith("Uid:")]
        require(len(uid_lines) == 1, "proc-unknown")
        uids = uid_lines[0].split()[1:]
        require(len(uids) == 4 and all(v.isdecimal() for v in uids),
                "proc-unknown")
        require(str(WORKER_UID) not in uids, "host-active")
        cgroup = (entry / "cgroup").read_text()
        require(bool(cgroup.strip()), "proc-unknown")
        require("product-factory-qa" not in cgroup, "host-active")


def identity(s):
    return {"device": s.st_dev, "inode": s.st_ino,
            "uid": s.st_uid, "gid": s.st_gid}


def fence_state(boot):
    s = checked(FENCE, private=True)
    require(s.st_size <= 64 and FENCE.read_text().strip() == boot,
            "fence-mismatch")
    return (s.st_dev, s.st_ino, s.st_uid, s.st_gid, s.st_mode,
            s.st_size, s.st_mtime_ns, s.st_ctime_ns)


def quarantine(args):
    require(os.geteuid() == 0, "privileges")
    for value in (args.boot_id, args.conversation_id):
        require(str(uuid.UUID(value)) == value, "arguments")
    require(re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", args.worker_id),
            "arguments")
    root = canonical(args.agent_run_root)
    cfg = read_json(CONFIG)
    name = cfg.get("user")
    require(type(name) is str and re.fullmatch(r"[a-z_][a-z0-9_-]*", name)
            and name != "root", "config")
    user = pwd.getpwnam(name)
    require(cfg.get("worker_id") == args.worker_id
            and cfg.get("agent_run_root") == str(root)
            and type(cfg.get("uid")) is int and cfg["uid"] == WORKER_UID
            and type(cfg.get("gid")) is int and cfg["gid"] == WORKER_UID
            and user.pw_uid == WORKER_UID and user.pw_gid == WORKER_UID,
            "config")
    for key in ("home", "factory_root", "workspace_root", "artifact_root",
                "private_root"):
        protected = canonical(cfg[key])
        require(not BACKUPS.is_relative_to(protected)
                and not protected.is_relative_to(BACKUPS), "unsafe-path")
    checked(CONFIG.parent, directory=True)
    checked(root, directory=True, owners={ROOT_UID, WORKER_UID})
    sessions = root / "qa-sessions"
    checked(sessions, directory=True, owners={ROOT_UID, WORKER_UID})
    checked(FENCE, private=True)
    checked(FENCE.parent, directory=True)
    cache = sessions / args.conversation_id
    source = None
    if cache.exists() or cache.is_symlink():
        source = checked(cache, directory=True, owners={ROOT_UID, WORKER_UID})
    checked(BACKUPS.parent, directory=True)
    if BACKUPS.exists() or BACKUPS.is_symlink():
        checked(BACKUPS, directory=True, private=True)
    # Refuse any protected root overlap, independent of configured path.
    require(not root.is_relative_to(BACKUPS)
            and not BACKUPS.is_relative_to(root), "unsafe-path")
    idle(args.boot_id, name)
    fence = fence_state(args.boot_id)
    BACKUPS.mkdir(mode=0o700, exist_ok=True)
    checked(BACKUPS, directory=True, private=True)
    lockfd = os.open(BACKUPS / "lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW,
                     0o600)
    with os.fdopen(lockfd, "r+") as lock:
        checked(BACKUPS / "lock", private=True)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        conversation = BACKUPS / args.conversation_id
        if conversation.exists() or conversation.is_symlink():
            checked(conversation, directory=True, private=True)
        else:
            conversation.mkdir(mode=0o700)
        target = conversation / args.boot_id
        backup = target / "cache"
        metadata = target / "metadata.json"
        receipt = {
            "workerId": args.worker_id, "bootId": args.boot_id,
            "conversationId": args.conversation_id, "agentRunRoot": str(root),
            "hostIdle": True, "unitDisabled": True, "cacheQuarantined": True,
            "attemptedFencePreserved": True, "backupPath": str(backup),
        }
        # Only boot-scoped native backups belong in a conversation namespace.
        # Private preparations live outside it, so unknown entries are never
        # mistaken for interrupted work or silently repaired.
        for sibling in conversation.iterdir():
            require(str(uuid.UUID(sibling.name)) == sibling.name,
                    "backup-collision")
            checked(sibling, directory=True, private=True)
            if sibling == target:
                continue
            require({p.name for p in sibling.iterdir()}
                    in ({"metadata.json"}, {"metadata.json", "cache"}),
                    "backup-collision")
            previous = read_json(sibling / "metadata.json", private=True)
            expected = {**receipt, "bootId": sibling.name,
                        "backupPath": str(sibling / "cache")}
            require(set(previous) == {"receipt", "cache"}
                    and previous["receipt"] == expected, "backup-collision")
            if (sibling / "cache").exists() or (sibling / "cache").is_symlink():
                require(previous["cache"] == identity(checked(
                    sibling / "cache", directory=True,
                    owners={ROOT_UID, WORKER_UID})), "backup-collision")
        if target.exists() or target.is_symlink():
            checked(target, directory=True, private=True)
            require({p.name for p in target.iterdir()}
                    in ({"metadata.json"}, {"metadata.json", "cache"}),
                    "backup-collision")
            saved = read_json(metadata, private=True)
            require(saved.get("receipt") == receipt, "backup-collision")
            require(set(saved) == {"receipt", "cache"}, "backup-collision")
            if backup.exists() or backup.is_symlink():
                require(source is None, "backup-collision")
                current = checked(backup, directory=True,
                                  owners={ROOT_UID, WORKER_UID})
            else:
                require(source is not None, "backup-collision")
                current = source
            require(saved["cache"] == identity(current), "backup-collision")
        else:
            require(source is not None, "cache-missing")
            saved = {"receipt": receipt, "cache": identity(source)}
        # A previous root invocation may have disabled the unit already.
        systemctl("disable")
        require(systemctl("is-enabled") == "disabled", "systemd")
        idle(args.boot_id, name)
        require(fence_state(args.boot_id) == fence, "fence-changed")
        if not target.exists():
            # Never expose partial metadata at the final boot namespace.
            # Interrupted preparation is harmless private debris, not a
            # backup, and is neither reused nor interpreted on retry.
            prepared = Path(tempfile.mkdtemp(prefix=".prepared-", dir=BACKUPS))
            checked(prepared, directory=True, private=True)
            fd = os.open(prepared / "metadata.json",
                         os.O_WRONLY | os.O_CREAT | os.O_EXCL
                         | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "w") as stream:
                json.dump(saved, stream, sort_keys=True)
                stream.flush()
                os.fsync(stream.fileno())
            sync_directory(prepared)
            # All cooperating callers hold the lock; root admins are trusted.
            require(not target.exists() and not target.is_symlink(),
                    "backup-collision")
            os.rename(prepared, target)
        # An earlier invocation may have completed either rename but failed a
        # barrier. Existing state is not proof of durability: replay the same
        # complete barriers on every success, before and after moving cache.
        checked(metadata, private=True)
        fd = os.open(metadata, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        for directory in (target, conversation, BACKUPS, BACKUPS.parent):
            sync_directory(directory)
        if source is not None:
            require(not backup.exists() and not backup.is_symlink(),
                    "backup-collision")
            require(identity(checked(cache, directory=True,
                                     owners={ROOT_UID, WORKER_UID}))
                    == saved["cache"], "cache-changed")
            require(cache.stat().st_dev == target.stat().st_dev, "filesystem")
            os.rename(cache, backup)
        sync_directory(target)
        sync_directory(sessions)
        require(identity(checked(backup, directory=True,
                                 owners={ROOT_UID, WORKER_UID}))
                == saved["cache"], "cache-changed")
        require(fence_state(args.boot_id) == fence, "fence-changed")
        return receipt


def main(argv=None):
    try:
        parser = Parser(add_help=False)
        for name in ("worker-id", "boot-id", "conversation-id", "agent-run-root"):
            parser.add_argument("--" + name, required=True)
        receipt = quarantine(parser.parse_args(argv))
        print(json.dumps(receipt, sort_keys=True))
        return 0
    except Refusal as error:
        category = str(error)
    except Exception:
        # This privileged CLI must not expose tracebacks, OS error paths,
        # subprocess output, or unexpected metadata values to SSM callers.
        category = "host-unknown"
    print(json.dumps({"error": category}), file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
