#!/usr/bin/env python3
"""Publish one runnable amd64 image; record its verified config and archive.

Authenticate Docker to ECR separately. This tool never deploys or drains.
Exporting the config avoids confusing a containerd image index ID with the
runtime config digest. An immutable tag containing an attestation is refused.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile


def run(command):
    return subprocess.run(command, check=True, capture_output=True, text=True,
                          stdin=subprocess.DEVNULL, timeout=600).stdout


def sha256(path):
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            checksum.update(chunk)
    return checksum.hexdigest()


def publish(args, archive):
    run(["docker", "image", "save", "--output", str(archive), args.source_image])
    with tarfile.open(archive) as exported:
        def read_json(name):
            entry = exported.getmember(name)
            if not entry.isfile() or entry.size > 1024 * 1024:
                raise ValueError("Invalid image archive metadata")
            data = exported.extractfile(entry).read()
            return data, json.loads(data)

        _, manifests = read_json("manifest.json")
        candidates = [m for m in manifests if args.source_image in (m.get("RepoTags") or [])]
        if len(candidates) != 1:
            raise ValueError("Ambiguous exported image")
        config_bytes, config = read_json(candidates[0]["Config"])

    if (config.get("os") != "linux" or config.get("architecture") != "amd64"
            or config.get("config", {}).get("Labels", {}).get(
                "org.opencontainers.image.revision") != args.revision):
        raise ValueError("Wrong image revision or platform")
    config_digest = "sha256:" + hashlib.sha256(config_bytes).hexdigest()
    image = args.registry + "/factory-coordinator:" + args.tag
    run(["docker", "tag", args.source_image, image])
    # Do not push the local containerd index/attestations to an immutable tag.
    pushed = run(["docker", "push", "--platform", "linux/amd64", image])
    digests = re.findall(r"\bdigest: (sha256:[a-f0-9]{64})\b", pushed)
    if len(digests) != 1:
        raise ValueError("Platform push returned no unambiguous manifest digest")
    # DescribeImages is already granted to the image publisher. Requiring a
    # registry read here would reproduce the worker's permission mistake.
    response = json.loads(run([
        "aws", "ecr", "describe-images", "--repository-name", "factory-coordinator",
        "--image-ids", "imageTag=" + args.tag, "--region", args.region, "--output", "json",
    ]))
    images = response.get("imageDetails", [])
    if len(images) != 1:
        raise ValueError("Published manifest unavailable")
    selected = images[0]
    image_digest = selected.get("imageDigest")
    if (selected.get("imageManifestMediaType") not in {
            "application/vnd.oci.image.manifest.v1+json",
            "application/vnd.docker.distribution.manifest.v2+json",
        } or selected.get("artifactMediaType") not in {
            "application/vnd.oci.image.config.v1+json",
            "application/vnd.docker.container.image.v1+json",
        } or image_digest != digests[0]):
        raise ValueError("Tag does not select the platform push's runnable image")
    return {"revision": args.revision, "image": args.registry + "/factory-coordinator@" + image_digest,
            "imageConfigDigest": config_digest, "platform": "linux/amd64",
            "archive": str(archive) if args.archive else None,
            "archiveSha256": sha256(archive), "verification": "published-platform-digest",
            "deployed": False}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-image", required=True)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--registry", required=True)
    parser.add_argument("--region", required=True)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--archive", type=Path)
    args = parser.parse_args(argv)
    try:
        if (not re.fullmatch(r"[a-f0-9]{40}", args.revision)
                or not re.fullmatch(r"[a-z]{2}(?:-gov)?-[a-z]+-[0-9]+", args.region)
                or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}", args.tag)
                or args.source_image.startswith("-")
                or not re.fullmatch(r"[0-9]{12}\.dkr\.ecr\." + re.escape(args.region)
                                    + r"\.amazonaws\.com", args.registry)):
            raise ValueError("Invalid publication inputs")
        os.umask(0o077)
        with tempfile.TemporaryDirectory(prefix="factory-image-") as temporary:
            archive = args.archive.absolute() if args.archive else Path(temporary) / "image.tar"
            # Never overwrite a previous release archive or follow a symlink.
            with archive.open("xb"):
                pass
            print(json.dumps(publish(args, archive), sort_keys=True))
        return 0
    except Exception:
        # Docker/AWS errors may contain private registry/authentication data.
        print('PUBLICATION_FAILED: inspect private Docker/ECR diagnostics; no release receipt emitted',
              file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
