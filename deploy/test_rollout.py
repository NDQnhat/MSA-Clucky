import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from ci_scope import scope
from images import configuration_revisions
from release_probe import deployed_commit
from rollout import GROUPS, changes

class RolloutTest(unittest.TestCase):
    def test_scope_includes_shared_changes_and_missed_releases(self):
        self.assertEqual(scope(["architechture/specs/feature.md"]), set())
        self.assertEqual(scope(["backend/ai-assistant-service/app/main.py"]), {"ai"})
        self.assertEqual(scope(["frontend/react/src/page.ts", "backend/build.gradle"]),
                         {"backend", "react", "ui"})
        self.assertEqual(scope(["config-repo/application.yml"]), scope(None))
        self.assertEqual(scope(["architechture/tasks/setup.sh"]), scope(None))

    def test_config_update_only_changes_owner_and_config_server(self):
        before = configuration_revisions({"config-repo/payment-service.yml": "a"})
        after = configuration_revisions({"config-repo/payment-service.yml": "b"})
        self.assertEqual({s for s in after if before[s] != after[s]}, {"config-server", "payment-service"})

    def test_reconcile_single_image_secret_and_unknown_baseline(self):
        for group, name in (("backend", "identity-service"), ("frontend", "admin")):
            old = {"services": {key: {"image": "a"} for key in GROUPS[group]}}
            self.assertEqual(changes(group, old, old), ())
            self.assertEqual(changes(group, None, old), GROUPS[group])
            for field in ("image", "environment", "labels"):
                new = json.loads(json.dumps(old))
                new["services"][name][field] = "b"
                self.assertEqual(changes(group, old, new), (name,))
            self.assertEqual(changes(group, old, dict(old, networks={})), GROUPS[group])

    def test_split_release_requires_smoke_marker_and_unchanged_inventory(self):
        sha = "b" * 40
        links = {"backend": "releases/" + "a" * 40 + "-1-1", "frontend": f"releases/{sha}-2-1"}
        state = {"links": links, "containers": {"admin": "verified"}}
        with TemporaryDirectory() as tmp, patch("release_probe.active_links", return_value=links), \
                patch("release_probe.state", return_value=state):
            root = Path(tmp)
            marker = root / "active-release.json"
            marker.write_text(json.dumps({"release": sha + "-2-1", "state": state}))
            self.assertEqual(deployed_commit(root), sha)
            (root / ".release-pending").touch()
            with self.assertRaises(ValueError):
                deployed_commit(root)
            (root / ".release-pending").unlink()
            state["containers"]["admin"] = "unexpected"
            with self.assertRaises(ValueError):
                deployed_commit(root)
