import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from operations.project import Project, slug, identifier, write_json
from operations.clone import test_settings
from operations.archives import content_digest, export_site

class OperationBoundaries(unittest.TestCase):
    def test_test_settings_preserve_business_rules_and_original(self):
        source = {"payment": {"provider": "yookassa"}, "domains": {"canonical": "legacy.test"}, "loyalty": {"cashbackPercent": 5}, "delivery": {"minOrder": 900}, "guestCabinet": {"enabled": True, "smtpUrl": "smtp://source.invalid"}, "channels": {"telegram": {"enabled": True, "chatId": "fixture"}}}
        before = copy.deepcopy(source)
        result = test_settings(source, "a.eco.test")
        self.assertEqual(source, before)
        self.assertEqual(result["loyalty"], source["loyalty"])
        self.assertEqual(result["delivery"], source["delivery"])
        self.assertEqual(result["payment"]["provider"], "mock")
        self.assertFalse(result["channels"]["telegram"]["enabled"])
        self.assertEqual(result["guestCabinet"]["smtpUrl"], "")
        self.assertEqual(result["domains"]["canonical"], "a.eco.test")

    def test_identifiers_reject_paths_and_sql(self):
        for value in ["../legacy", "a/b", "a;drop", "", "UPPER", "a\\b"]:
            with self.assertRaises((ValueError, TypeError)):
                slug(value)
        with self.assertRaises(ValueError):
            identifier("a; drop database")

    def test_project_cannot_point_to_original_database_container(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work) / "fkussEco"
            write_json(root / "ops/project.json", {"project": "fkuss-eco"})
            write_json(root / "secrets/operations.json", {"db_container": "buxara-db-1"})
            with self.assertRaises(ValueError):
                Project(root)

    def test_path_escape_and_missing_sites_fail_closed(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work) / "fkussEco"
            write_json(root / "ops/project.json", {"project": "fkuss-eco"})
            write_json(root / "secrets/operations.json", {"db_container": "fkuss-eco-db-1", "databases": {"platform": {"name": "eco_platform"}}})
            write_json(root / "secrets/runtime/tenants.json", {"tenants": [{"slug": "a", "state": "active"}]})
            project = Project(root)
            with self.assertRaises(ValueError):
                project.path("../legacy")
            with patch.object(project, "states", return_value=[]):
                self.assertTrue(project.sync_states())
            self.assertEqual(project.tenants[0]["state"], "suspended")

    def test_export_matches_platform_filename_contract_and_contains_no_env(self):
        import tarfile
        from unittest.mock import Mock
        with tempfile.TemporaryDirectory() as work:
            root = Path(work) / "fkussEco"
            (root / "sites/a/content").mkdir(parents=True)
            (root / "sites/a/content/menu.json").write_text("{}")
            project = Mock(root=root)
            project.path.side_effect = lambda name: root / name
            project.dump.side_effect = lambda name, path: path.write_bytes(b"fixture-dump")
            result = export_site(project, "a")
            # This is the established platform export-access filename contract.
            self.assertRegex(result, r"^a-\d{8}-\d{6}\.tar\.gz$")
            with tarfile.open(root / "exports" / result) as archive:
                self.assertIn("database.dump", archive.getnames())
                self.assertIn("content/menu.json", archive.getnames())
                self.assertFalse(any("secret" in name or name.endswith(".env") for name in archive.getnames()))

    def test_content_digest_changes_on_file_change(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work)
            (path / "a.webp").write_bytes(b"first")
            before = content_digest(path)
            (path / "a.webp").write_bytes(b"second")
            self.assertNotEqual(before, content_digest(path))

if __name__ == "__main__":
    unittest.main()
