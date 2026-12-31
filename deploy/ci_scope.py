"""Use the PR base or last verified production SHA, including missed pushes."""
import os
from release_gate import changed_files, documentation_only

def scope(paths):
    all_checks = {"backend", "ai", "nextjs", "react", "ui"}
    if not paths:
        return all_checks
    checks = set()
    for path in paths:
        if documentation_only([path]):
            continue
        if path.startswith("backend/ai-assistant-service/"):
            checks.add("ai")
        elif path.startswith("backend/"):
            checks.add("backend")
        elif path.startswith("frontend/nextjs/"):
            checks.update(("nextjs", "ui"))
        elif path.startswith("frontend/react/"):
            checks.update(("react", "ui"))
        else:
            return all_checks
    return checks

if __name__ == "__main__":
    paths = changed_files(os.environ["BASE_SHA"], os.environ["GITHUB_SHA"])
    checks = scope(paths)
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        for check in ("backend", "ai", "nextjs", "react", "ui"):
            print(f"{check}={str(check in checks).lower()}", file=out)
    print("Required checks:", ", ".join(sorted(checks)) or "documentation only")
