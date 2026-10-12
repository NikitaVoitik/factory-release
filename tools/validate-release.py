#!/usr/bin/env python3
"""Run native release proofs before the production maintenance window.

Use an already loaded image, or an archive transferred using existing S3 access.
No ECR login/pull, IAM changes, production drain, service changes or model turns.
Root may run Docker proofs and run the browser proof as the prepared worker user.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import pwd
import re
import shlex
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent
BROWSER_KEYS = {"PLAYWRIGHT_MCP_BROWSER", "PLAYWRIGHT_MCP_HEADLESS", "PLAYWRIGHT_MCP_SANDBOX",
                "PLAYWRIGHT_MCP_EXECUTABLE_PATH", "PLAYWRIGHT_BROWSERS_PATH"}


def run(command, environment=None):
    return subprocess.run(command, cwd=ROOT, env=environment, check=True, capture_output=True,
                          text=True, stdin=subprocess.DEVNULL, timeout=900).stdout


def validate(args):
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise ValueError("Native Linux x64 is required; run this on CI or the prepared Linux host")
    user = pwd.getpwnam(args.user) if args.user else pwd.getpwuid(os.geteuid())
    if user.pw_uid == 0 or os.geteuid() not in {0, user.pw_uid}:
        raise ValueError("Browser proof requires the prepared nonroot user")
    browser = {}
    for line in args.browser_env.read_text().splitlines():
        parts = shlex.split(line, comments=True)
        if parts and parts[0] == "export":
            parts = parts[1:]
        if not parts:
            continue
        if len(parts) != 1 or "=" not in parts[0]:
            raise ValueError("Invalid prepared browser environment")
        key, value = parts[0].split("=", 1)
        if key not in BROWSER_KEYS or key in browser or not value:
            raise ValueError("Invalid prepared browser environment")
        browser[key] = value
    for key, expected in {"PLAYWRIGHT_MCP_BROWSER": "chromium", "PLAYWRIGHT_MCP_HEADLESS": "true",
                          "PLAYWRIGHT_MCP_SANDBOX": "true"}.items():
        if key in browser and browser[key] != expected:
            raise ValueError("Prepared browser settings disagree with native proof")
        browser[key] = expected
    executable = browser.get("PLAYWRIGHT_MCP_EXECUTABLE_PATH", "")
    if not executable or not Path(executable).is_absolute() or not os.access(executable, os.X_OK):
        raise ValueError("Prepared Chromium executable is missing")
    browser.setdefault("PLAYWRIGHT_BROWSERS_PATH", user.pw_dir + "/.cache/ms-playwright")
    daemon = json.loads(run(["docker", "info", "--format", "{{json .}}"] ))
    if daemon.get("OSType") != "linux" or daemon.get("Architecture") not in {"x86_64", "amd64"}:
        raise ValueError("Docker must also run native Linux x64; emulation is refused")
    if args.archive:
        checksum = hashlib.sha256()
        with args.archive.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                checksum.update(chunk)
        if checksum.hexdigest() != args.archive_sha256:
            raise ValueError("Transferred image archive checksum mismatch")
        run(["docker", "load", "--input", str(args.archive)])
    images = json.loads(run(["docker", "image", "inspect", args.image]))
    if (len(images) != 1 or images[0].get("Os") != "linux"
            or images[0].get("Architecture") != "amd64"
            or images[0].get("Config", {}).get("Labels", {}).get(
                "org.opencontainers.image.revision") != args.revision):
        raise ValueError("Loaded image revision/platform mismatch; transfer a verified archive via S3")
    if args.preflight:
        return {"status": "prepared-not-validated", "revision": args.revision, "suites": []}
    pnpm = shutil.which("pnpm")
    if not pnpm:
        raise ValueError("Prepared pnpm executable is missing")
    artifacts = Path(tempfile.mkdtemp(prefix=".release-validation-", dir=ROOT))
    # Root and nonroot suites must not share Playwright's default report paths.
    artifacts.chmod(0o711)
    folders = {}
    for name in ("image-deployment", "native-browser"):
        folder = artifacts / name
        folder.mkdir(mode=0o700)
        if name == "native-browser" and os.geteuid() == 0:
            os.chown(folder, user.pw_uid, user.pw_gid)
        folders[name] = folder

    def reports(name):
        folder = folders[name]
        return {"FACTORY_QA_ARTIFACT_DIR": str(folder / "tests"),
                "PLAYWRIGHT_JSON_OUTPUT_FILE": str(folder / "results.json"),
                "PLAYWRIGHT_HTML_OUTPUT_DIR": str(folder / "html")}

    environment = {"HOME": user.pw_dir, "USER": user.pw_name, "LOGNAME": user.pw_name,
                   "PATH": str(Path(pnpm).parent) + ":/opt/product-factory-qa/bin:" + os.defpath,
                   "LANG": "C.UTF-8", "CI": "1", "FACTORY_CONTAINER_SMOKE": "1",
                   "FACTORY_DEPLOY_SMOKE": "1", "FACTORY_CONTAINER_IMAGE": args.image}
    environment.update(reports("image-deployment"))
    run(["pnpm", "exec", "playwright", "test", "tests/api/coordinator-container.spec.ts",
         "tests/api/coordinator-deploy.spec.ts", "tests/api/coordinator-deploy-transport.spec.ts",
         "tests/api/worker-https.spec.ts", "--project=api", "--workers=1", "--retries=0"], environment)
    environment = {k: v for k, v in environment.items() if not k.startswith("FACTORY_")}
    environment.update(browser | {"FACTORY_QA_RUNTIME_SMOKE": "1", "FACTORY_QA_CANVAS_SMOKE": "1"})
    environment.update(reports("native-browser"))
    command = ["pnpm", "exec", "playwright", "test", "tests/api/qa-browser-runtime.spec.ts",
               "tests/api/qa-canvas-tools.spec.ts", "--project=api", "--workers=1", "--retries=0"]
    if os.geteuid() == 0:
        command = ["/usr/sbin/runuser", "-u", user.pw_name, "--", *command]
    run(command, environment)
    return {"status": "validated-not-deployed", "revision": args.revision, "image": args.image,
            "imageConfigDigest": images[0]["Id"], "platform": "linux/amd64",
            "suites": ["image-deployment", "native-browser"], "modelTurns": 0,
            "artifacts": {name: str(folder) for name, folder in folders.items()}}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--browser-env", type=Path,
                        default=Path("/opt/product-factory-qa/qa-browser.env"))
    parser.add_argument("--user")
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--archive-sha256")
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if (not re.fullmatch(r"[a-f0-9]{40}", args.revision) or args.image.startswith("-")
                or bool(args.archive) != bool(args.archive_sha256)
                or (args.archive_sha256 and not re.fullmatch(r"[a-f0-9]{64}", args.archive_sha256))
                or args.output.exists() or args.output.is_symlink()):
            raise ValueError("Invalid validation inputs or occupied receipt path")
        proof = validate(args)
        if not args.preflight:
            with args.output.open("x") as output:
                output.write(json.dumps(proof, sort_keys=True) + "\n")
        print(json.dumps(proof, sort_keys=True))
        return 0
    except Exception as error:
        # Never print captured browser/provider stdout/stderr on an error path.
        message = str(error) if isinstance(error, ValueError) else "inspect private native test diagnostics"
        if isinstance(error, (subprocess.CalledProcessError, subprocess.TimeoutExpired)):
            diagnostic = args.output.with_name(args.output.name + ".failure.log")
            try:
                fd = os.open(diagnostic, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w") as output:
                    for content in (error.stdout, error.stderr):
                        if content:
                            output.write(content.decode(errors="replace") if isinstance(content, bytes) else content)
                            output.write("\n")
                message += " at " + str(diagnostic)
            except OSError:
                pass
        print("VALIDATION_FAILED: " + message, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
