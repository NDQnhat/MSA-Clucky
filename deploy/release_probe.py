"""Read-only production probe sent to the VPS over pinned SSH stdin.

Print the deployed commit only when backend and frontend release links,
running application images and health states agree with the saved manifests.
"""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys


RELEASE_PATTERN = re.compile(r"releases/([0-9a-f]{40})-[0-9]+-[0-9]+\Z")
JAVA = (
    "config-server", "discovery-server", "identity-service", "catalog-store-service",
    "cart-order-service", "payment-service", "promotion-loyalty-service", "shipping-service",
    "notification-service", "review-report-service", "audit-service", "api-gateway",
)
PYTHON = ("ai-assistant-service",)
BACKEND = JAVA + PYTHON
FRONTEND = ("customer", "admin")
INFRA = ("postgres", "redis", "kafka")
IMAGE_PATTERN = re.compile(r"ghcr\.io/[a-z0-9_.-]+/[a-z0-9_.-]+/[a-z0-9-]+@sha256:[a-f0-9]{64}\Z")


def docker_output(*args):
    result = subprocess.run(
        ["docker", *args], capture_output=True, text=True, timeout=20, check=False,
    )
    if result.returncode:
        raise RuntimeError("Cannot verify running Docker containers")
    return result.stdout


def verify_services(root, group, project, names):
    path = root / group / "current" / "images.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))["services"]
    if set(manifest) != set(names):
        raise ValueError("Incomplete image manifest")
    identifiers = docker_output(
        "ps", "--quiet", "--filter", f"label=com.docker.compose.project={project}",
    ).splitlines()
    if not identifiers:
        raise RuntimeError("No running application containers")
    containers = json.loads(docker_output("inspect", *identifiers))
    actual = {}
    for container in containers:
        labels = container["Config"]["Labels"] or {}
        name = labels.get("com.docker.compose.service")
        if name in manifest or (group == "backend" and name in INFRA):
            if name in actual:
                raise RuntimeError("Duplicate service container")
            actual[name] = container
    if set(actual) != set(names) | (set(INFRA) if group == "backend" else set()):
        raise RuntimeError("Application container missing")
    if any(item["State"].get("Health", {}).get("Status") != "healthy" for item in actual.values()):
        raise RuntimeError("Container health is not verified")

    for name in names:
        expected = manifest[name]
        expected_image = expected["image"]
        container = actual[name]
        if not IMAGE_PATTERN.fullmatch(expected_image):
            raise ValueError("Release manifest lacks an immutable digest")
        if container["Config"]["Image"] != expected_image:
            raise RuntimeError("Running image differs from active release")
        labels = container["Config"]["Labels"] or {}
        for label, value in expected.get("labels", {}).items():
            if label == "com.clucky.firebase-credential":
                value = hashlib.sha256((root / "secrets/firebase-service-account.json").read_bytes()).hexdigest()
            if labels.get(label) != value:
                raise RuntimeError("Active configuration label differs")
    return {name: item["Id"] for name, item in actual.items()}


def active_links(root):
    targets = {}
    for group in ("backend", "frontend"):
        target = os.readlink(root / group / "current")
        if not RELEASE_PATTERN.fullmatch(target):
            raise ValueError("Invalid active release link")
        targets[group] = target
    return targets

def inventory(root):
    return {**verify_services(root, "backend", "clucky-backend", BACKEND),
            **verify_services(root, "frontend", "clucky-frontend", FRONTEND)}

def state(root):
    files = ("backend/current/runtime.env", "backend/current/images.json", "backend/current/compose.yml",
             "frontend/current/images.json", "frontend/current/compose.yml", "frontend/current/release.env",
             "backend/current/smoke.py", "backend/current/configuration-revision")
    revision = (root / "backend/current/configuration-revision").read_text().strip()
    if not re.fullmatch("[a-f0-9]{40}", revision):
        raise ValueError("Invalid configuration revision")
    snapshot = root / "backend/configs" / revision
    if not (snapshot / "application.yml").is_file():
        raise ValueError("Missing configuration snapshot")
    files += tuple(str(path.relative_to(root)) for path in snapshot.glob("*.yml"))
    return {"links": active_links(root), "containers": inventory(root),
            "files": {name: hashlib.sha256((root / name).read_bytes()).hexdigest() for name in files}}

def deployed_commit(root):
    root = Path(root)
    targets = active_links(root)
    marker = root / "active-release.json"
    if (root / ".release-pending").exists():
        raise ValueError("Previous rollout incomplete")
    if marker.exists():
        saved = json.loads(marker.read_text())
        match = RELEASE_PATTERN.fullmatch("releases/" + saved["release"])
        if not match or saved["state"] != state(root):
            raise ValueError("Active release changed after smoke verification")
        return match.group(1)
    if targets["backend"] != targets["frontend"]:
        raise ValueError("Backend and frontend releases differ")
    inventory(root)
    return RELEASE_PATTERN.fullmatch(targets["backend"]).group(1)


if __name__ == "__main__":
    try:
        if len(sys.argv) != 2:
            raise ValueError("VPS root is required")
        print(deployed_commit(sys.argv[1]))
    except (OSError, ValueError, KeyError, TypeError, RuntimeError,
            subprocess.TimeoutExpired, json.JSONDecodeError):
        # Never print Docker inspect output, which can contain private env vars.
        sys.exit(1)
