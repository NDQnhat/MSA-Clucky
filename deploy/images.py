import hashlib
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).parent / "backend"))
from prepare import validate_environment
from release_probe import JAVA as BACKEND, PYTHON as PYTHON_BACKEND

FRONTEND = {"customer": "nextjs", "admin": "react"}
IMAGE_PATTERN = r"ghcr\.io/[a-z0-9_.-]+/[a-z0-9_.-]+/[a-z0-9-]+:input-[a-f0-9]{64}"


def build_args(service, environment, backend):
    if service in BACKEND:
        return {"SERVICE_NAME": service}
    if service in PYTHON_BACKEND:
        return {}
    if service == "admin":
        return {"VITE_API_URL": environment.get("PUBLIC_API_URL", ""),
                "VITE_MAPBOX_ACCESS_TOKEN": backend.get("VITE_MAPBOX_ACCESS_TOKEN", "")}
    if service != "customer":
        raise ValueError("Unknown image service")
    return {
        "NEXT_PUBLIC_API_URL": environment.get("PUBLIC_API_URL", ""),
        "NEXT_PUBLIC_FIREBASE_API_KEY": environment.get("FIREBASE_API_KEY", ""),
        "NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN": environment.get("FIREBASE_AUTH_DOMAIN", ""),
        "NEXT_PUBLIC_FIREBASE_PROJECT_ID": environment.get("FIREBASE_PROJECT_ID", ""),
        "NEXT_PUBLIC_M3_DEMO_ENABLED": environment.get("CUSTOMER_DEMO_ENABLED", "false"),
        "NEXT_PUBLIC_PAYMENT_SIMULATION_ENABLED": "false",
        "NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN": backend.get("NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN", ""),
    }


def fingerprint(service, files, arguments, refresh=""):
    selected = {}
    for name, object_id in files.items():
        # GitHub Actions runs the packaging process but is not part of an image.
        # A workflow-only edit must not invalidate every published image.
        include = name == "deploy/images.py"
        if service in BACKEND:
            # Production packages a runner-built JAR with runtime.Dockerfile.
            # deploy/backend/Dockerfile is used only by local Compose builds.
            include |= name == "deploy/backend/runtime.Dockerfile"
            if name.startswith("backend/"):
                component = name.split("/")[1]
                if name.startswith(f"backend/{component}/src/test/") or name == f"backend/{component}/README.md":
                    continue
                include |= (component not in BACKEND and component not in PYTHON_BACKEND) or component == service or name.endswith(".gradle")
        elif service in PYTHON_BACKEND:
            relative = name.removeprefix(f"backend/{service}/")
            include |= relative != name and (relative.startswith(("app/", "knowledge/", "sql/"))
                                             or relative in ("Dockerfile", "requirements.txt", ".dockerignore"))
        else:
            prefix = f"frontend/{FRONTEND[service]}/"
            include |= name.startswith(prefix) and not (
                name.startswith(prefix + "tests/") or name == prefix + "README.md")
        if include:
            selected[name] = object_id
    return hashlib.sha256(json.dumps([selected, arguments, refresh], sort_keys=True).encode()).hexdigest()


def image_digest(image, required=False):
    if not re.fullmatch(IMAGE_PATTERN, image):
        raise ValueError("Invalid registry image reference")
    result = subprocess.run(["docker", "buildx", "imagetools", "inspect", image],
                            capture_output=True, text=True, timeout=45)
    match = re.search(r"^Digest:\s+(sha256:[a-f0-9]{64})\s*$", result.stdout, re.MULTILINE)
    if result.returncode == 0 and match:
        return match[1]
    if not required and result.returncode and re.search(
            r"manifest unknown|manifest_unknown|: not found\b|404 Not Found", result.stderr, re.I):
        return None
    raise ValueError(f"Cannot resolve published image: {image}. Check GHCR permissions and connectivity.")

def configuration_revisions(files):
    """Unknown configuration names are shared to avoid missing a reload."""
    inputs = {key: value for key, value in files.items()
              if key.startswith("config-repo/") and key.endswith((".yml", ".yaml", ".properties"))}
    revisions = {}
    for service in BACKEND:
        selected = {}
        for key, value in inputs.items():
            stem = Path(key).stem
            owner = next((name for name in BACKEND if stem in (name, name + "-prod")), None)
            if owner is None or owner == service or service == "config-server":
                selected[key] = value
        revisions[service] = hashlib.sha256(json.dumps(selected, sort_keys=True).encode()).hexdigest()
    return revisions

def validate_inputs():
    backend = validate_environment(os.environ["BACKEND_ENV_JSON"])
    for name in ("FIREBASE_API_KEY", "FIREBASE_AUTH_DOMAIN", "FIREBASE_PROJECT_ID"):
        if not os.environ.get(name):
            raise ValueError(f"Set {name} before deploying")
    if not all(backend.get(name) for name in ("NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN", "VITE_MAPBOX_ACCESS_TOKEN")):
        raise ValueError("Set both public Mapbox tokens before deploying")
    return backend


def plan():
    repository = os.environ["GITHUB_REPOSITORY"].lower()
    if not re.fullmatch(r"[a-z0-9_.-]+/[a-z0-9_.-]+", repository):
        raise ValueError("Invalid repository")
    backend = validate_inputs()
    entries = subprocess.check_output(["git", "ls-tree", "-rz", "HEAD"]).decode().split("\0")
    files = {entry.split("\t", 1)[1]: entry.split("\t", 1)[0] for entry in entries if entry}
    configuration = subprocess.check_output(["git", "rev-parse", "HEAD:config-repo"], text=True).strip()
    images = {}
    builds = []
    for service in (*FRONTEND, *BACKEND, *PYTHON_BACKEND):
        arguments = build_args(service, os.environ, backend)
        if any(any(ord(char) < 32 for char in value) for value in arguments.values()):
            raise ValueError("Build arguments cannot contain control characters")
        key = fingerprint(service, files, arguments, os.environ.get("IMAGE_CACHE_EPOCH", ""))
        image = f"ghcr.io/{repository}/{service}:input-{key}"
        images[service] = {"image": image, "arguments": arguments}
    with ThreadPoolExecutor(max_workers=4) as pool:
        digests = list(pool.map(image_digest, [record["image"] for record in images.values()]))
    for service, digest in zip(images, digests):
        images[service]["digest"] = digest
        if digest is None:
            builds.append(service)
        print(f"{service}: {'reuse' if digest else 'build'}")
    Path("release-plan.json").write_text(json.dumps({"images": images, "configuration": configuration,
        "revisions": configuration_revisions(files), "builds": builds}) + "\n")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write(f"builds={json.dumps(list(range(len(builds))))}\n")
        output.write(f"release_id={os.environ['RELEASE_ID']}\n")

def select_build(index):
    release = json.loads(Path("release-plan.json").read_text())
    if not index.isdecimal() or int(index) >= len(release["builds"]):
        raise ValueError("Invalid build index")
    service = release["builds"][int(index)]
    if service not in (*BACKEND, *PYTHON_BACKEND, *FRONTEND):
        raise ValueError("Unknown image service")
    image = release["images"][service]["image"]
    if not re.fullmatch(IMAGE_PATTERN, image):
        raise ValueError("Invalid registry image reference")
    if service in BACKEND:
        context, dockerfile = "backend", "deploy/backend/runtime.Dockerfile"
    elif service in PYTHON_BACKEND:
        context, dockerfile = f"backend/{service}", f"backend/{service}/Dockerfile"
    else:
        context, dockerfile = f"frontend/{FRONTEND[service]}", f"frontend/{FRONTEND[service]}/Dockerfile"
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        for name, value in {"service": service, "context": context, "dockerfile": dockerfile, "image": image}.items():
            output.write(f"{name}={value}\n")


def bundle():
    release = json.loads(Path("release-plan.json").read_text())
    if set(release["images"]) != set(BACKEND) | set(PYTHON_BACKEND) | set(FRONTEND):
        raise ValueError("Release must contain every service")
    configuration = release["configuration"]
    if not re.fullmatch(r"[a-f0-9]{40}", configuration):
        raise ValueError("Invalid configuration revision")
    services = {}
    pending = [item for item in release["images"].values() if not item["digest"]]
    with ThreadPoolExecutor(max_workers=4) as pool:
        for item, digest in zip(pending, pool.map(lambda entry: image_digest(entry["image"], required=True), pending)):
            item["digest"] = digest
    for service, record in release["images"].items():
        if not re.fullmatch(IMAGE_PATTERN, record["image"]):
            raise ValueError("Invalid registry image reference")
        digest = record["digest"]
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
            raise ValueError("Invalid image digest")
        services[service] = {"image": record["image"].split(":")[0] + "@" + digest}
        if service in BACKEND:
            revision = release.get("revisions", {}).get(service, configuration)
            if not re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", revision):
                raise ValueError("Invalid service configuration revision")
            services[service]["labels"] = {"com.clucky.configuration": revision}
    services["config-server"]["volumes"] = [
        f"${{VPS_WORKDIR}}/backend/configs/{configuration}:/config-repo:ro"
    ]
    services["identity-service"]["labels"]["com.clucky.firebase-credential"] = "${FIREBASE_CREDENTIAL_REVISION:?Credential revision is required}"
    for directory, names in (("backend-bundle", (*BACKEND, *PYTHON_BACKEND)), ("bundle", FRONTEND)):
        Path(directory).mkdir(exist_ok=True)
        Path(directory, "images.json").write_text(json.dumps({"services": {name: services[name] for name in names}}, indent=2) + "\n")
    Path("backend-bundle/configuration-revision").write_text(configuration + "\n")


if __name__ == "__main__":
    if sys.argv[1:] == ["validate"]:
        from identity.firebase_secret import validate_account
        validate_inputs()
        if validate_account(os.environ["FIREBASE_SERVICE_ACCOUNT_JSON"])["project_id"] != os.environ["FIREBASE_PROJECT_ID"]:
            sys.exit("Firebase server credential and frontend project must match.")
    elif sys.argv[1:] == ["plan"]:
        plan()
    elif sys.argv[1:] == ["bundle"]:
        bundle()
    elif len(sys.argv) == 3 and sys.argv[1] == "select":
        select_build(sys.argv[2])
    elif len(sys.argv) == 3 and sys.argv[1] == "args":
        service = sys.argv[2]
        arguments = json.loads(Path("release-plan.json").read_text())["images"][service]["arguments"]
        if set(arguments) != set(build_args(service, {}, {})) or any(
            not isinstance(value, str) or any(ord(char) < 32 for char in value)
            for value in arguments.values()
        ):
            raise ValueError("Invalid build arguments in release plan")
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            output.write("args<<CLUCKY_BUILD_ARGS\n")
            output.write("\n".join(f"{name}={value}" for name, value in arguments.items()))
            output.write("\nCLUCKY_BUILD_ARGS\n")
    else:
        sys.exit("Usage: images.py plan | bundle | select INDEX | args SERVICE")
