#!/usr/bin/env python3
"""Regenerate tools/qa-runner-seccomp.json from Docker's pinned default profile.

The QA runner keeps Docker's default seccomp profile and allows only the
namespace syscalls that Codex's bwrap shell sandbox and Chromium's sandbox use
from an unprivileged container: clone/unshare (new user namespaces), mount,
umount2 and pivot_root (bwrap's private root) and chroot (Chromium). The
container still drops every capability and sets no-new-privileges, so the
CAP_SYS_ADMIN-gated remainder (bpf, perf_event_open, setns, the new mount API,
...) stays denied. Verified on 2026-11-07 against Codex 0.159.2 and the pinned
Playwright MCP Chromium: Docker's unmodified default makes bwrap fail with
"No permissions to create a new namespace"; Chromium aborts without chroot.

Usage: python3 tools/qa-runner-seccomp.py > tools/qa-runner-seccomp.json
"""

import hashlib
import json
import sys
import urllib.request

SOURCE = "https://raw.githubusercontent.com/moby/moby/v25.0.8/profiles/seccomp/default.json"
SOURCE_SHA256 = "9c1025c88ccaa517b648da571961838744ea2137f176bfe6a48b21294cae9c76"
NAMESPACE_SYSCALLS = ("chroot", "clone", "mount", "pivot_root", "umount2", "unshare")


def derive(profile):
    """Move the namespace syscalls out of capability/argument-gated rules."""
    rules = []
    for rule in profile["syscalls"]:
        names = [name for name in rule["names"] if name not in NAMESPACE_SYSCALLS]
        if names:
            rules.append({**rule, "names": names})
    rules.append({
        "names": list(NAMESPACE_SYSCALLS),
        "action": "SCMP_ACT_ALLOW",
        "comment": "Factory QA runner: unprivileged user-namespace sandboxes (Codex bwrap, Chromium)",
    })
    return {**profile, "syscalls": rules}


def main():
    with urllib.request.urlopen(SOURCE, timeout=30) as response:
        payload = response.read()
    if hashlib.sha256(payload).hexdigest() != SOURCE_SHA256:
        raise SystemExit("Docker default seccomp profile does not match its pin")
    json.dump(derive(json.loads(payload)), sys.stdout, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
