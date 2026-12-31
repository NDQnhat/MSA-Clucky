"""Run on the VPS under the stack lock. Private inputs arrive solely on stdin."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

if (Path(__file__).parent / "identity").is_dir():
    sys.path.insert(0, str(Path(__file__).parent / "identity"))
    sys.path.insert(0, str(Path(__file__).parent / "backend"))
from firebase_secret import install, validate_account
from prepare import prepare
from release_probe import BACKEND, FRONTEND, INFRA, RELEASE_PATTERN, deployed_commit, state

GROUPS = {"backend": INFRA + BACKEND, "frontend": FRONTEND}

def model(directory, group):
    env = directory / ("runtime.env" if group == "backend" else "release.env")
    result = subprocess.run([
        "docker", "compose", "-p", "clucky-" + group, "--project-directory", str(directory),
        "--env-file", str(env), "-f", str(directory / "compose.yml"), "-f", str(directory / "images.json"),
        "config", "--format", "json",
    ], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=True)
    return json.loads(result.stdout)

def changes(group, prior, desired):
    names = GROUPS[group]
    if set(desired["services"]) != set(names):
        raise ValueError("Unexpected service inventory")
    def shared(config):
        return {key: val for key, val in config.items() if key != "services" and not key.startswith("x-")}
    if not prior or shared(prior) != shared(desired) or set(prior["services"]) != set(names):
        return names
    return tuple(name for name in names if prior["services"][name] != desired["services"][name])

def apply(root, release, force, payload):
    if not RELEASE_PATTERN.fullmatch("releases/" + release):
        raise ValueError("Invalid release")
    incoming = {group: root / group / "incoming" / release for group in GROUPS}
    for group, path in incoming.items():
        if (root / group / "releases" / release).exists():
            raise ValueError("Release already applied")
        if path.resolve() != path or not path.is_dir():
            raise ValueError("Invalid incoming directory")
        subprocess.run(["sha256sum", "--strict", "--quiet", "--check", "SHA256SUMS"], cwd=path, check=True)
    if not force and (root / "active-release.json").is_file():
        try:
            deployed_commit(root)
        except (OSError, ValueError, TypeError, RuntimeError, KeyError, subprocess.TimeoutExpired):
            force = True
    else:
        force = True

    account = validate_account(payload["firebase"])
    if account["project_id"] != payload["project"]:
        raise ValueError("Inconsistent Firebase project")
    prepare(root, release, payload["backend"], (json.dumps(account) + "\n").encode())
    scopes = {}
    for group, path in incoming.items():
        current = root / group / "current"
        desired = model(path, group)
        try:
            prior = None if force else model(current.resolve(), group)
        except (OSError, ValueError, subprocess.SubprocessError):
            prior = None
        selected = changes(group, prior, desired)
        if group == "backend":
            # A release script or smoke contract may change independently of Compose.
            if prior and any((path / file).read_bytes() != (current / file).read_bytes()
                             for file in ("smoke.py", "deploy.sh")):
                selected = GROUPS[group]
            if prior and not selected:
                def runtime(folder):
                    return {line for line in (folder / "runtime.env").read_text().splitlines()
                            if not line.startswith("IMAGE_TAG=")}
                if runtime(path) != runtime(current):
                    selected = GROUPS[group]
        elif prior and (path / "deploy.sh").read_bytes() != (current / "deploy.sh").read_bytes():
            selected = GROUPS[group]
        scopes[group] = selected
        print(group, ":", ", ".join(selected) or "unchanged", flush=True)

    pending = root / ".release-pending"
    pending.write_text(release + "\n")
    if scopes["backend"]:
        install(root, payload["firebase"])
    for group, selected in scopes.items():
        path = incoming[group]
        if not selected:
            # Only the verified, newly uploaded directory for this run.
            shutil.rmtree(path)
            continue
        subprocess.run(["bash", str(path / "deploy.sh"), "apply", release, *selected], check=True)
    start = time.monotonic()
    current = root / "backend/current"
    env = dict(os.environ)
    for line in (current / "runtime.env").read_text().splitlines():
        key, value = line.split("=", 1)
        if key in ("FRONTEND_CUSTOMER_URL", "FRONTEND_ADMIN_URL"):
            env[key] = value[1:-1]
    subprocess.run([sys.executable, str(current / "smoke.py")], env=env, check=True)
    print(f"Public smoke: {time.monotonic() - start:.1f}s", flush=True)
    record = {"release": release, "state": state(root)}
    temporary = root / f".active-{release}.tmp"
    with temporary.open("x") as out:
        json.dump(record, out)
    temporary.replace(root / "active-release.json")
    pending.unlink()

if __name__ == "__main__":
    try:
        os.umask(0o077)
        apply(Path(os.environ["VPS_WORKDIR"]), sys.argv[1], sys.argv[2] == "full", json.load(sys.stdin))
    except (KeyError, OSError, ValueError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        # Exceptions can include private configuration. Only emit the failure class and location.
        import traceback
        print(f"Rollout stopped ({type(error).__name__}). Check configuration, backups and health.", file=sys.stderr)
        traceback.print_tb(error.__traceback__, file=sys.stderr)
        sys.exit(1)
