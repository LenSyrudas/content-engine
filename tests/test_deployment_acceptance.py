import unittest
from unittest.mock import patch

from tests import deployment_acceptance


class DeploymentPrecheckTests(unittest.TestCase):
    def test_empty_powershell_result_means_no_existing_installation(self):
        with patch.object(deployment_acceptance, "powershell_json", return_value={"raw": ""}):
            self.assertEqual(deployment_acceptance.existing_installations(), [])

    def test_single_installation_is_normalized_to_a_list(self):
        installation = {"DisplayName": "Content Engine", "DisplayVersion": "3.0.0"}
        with patch.object(deployment_acceptance, "powershell_json", return_value=installation):
            self.assertEqual(deployment_acceptance.existing_installations(), [installation])

    def test_multiple_installations_remain_a_list(self):
        installations = [{"DisplayName": "Content Engine"}, {"DisplayName": "Content Engine"}]
        with patch.object(deployment_acceptance, "powershell_json", return_value=installations):
            self.assertEqual(deployment_acceptance.existing_installations(), installations)

    def test_inspection_failure_is_not_treated_as_no_installation(self):
        with patch.object(deployment_acceptance, "powershell_json", return_value={"error": "registry unavailable"}):
            with self.assertRaisesRegex(RuntimeError, "registry unavailable"):
                deployment_acceptance.existing_installations()

    def test_versioned_display_name_and_uninstall_identity_are_queried(self):
        installation = {
            "DisplayName": "Content Engine 2.9.0",
            "DisplayVersion": "2.9.0",
            "UninstallString": '"D:\\Content Engine\\Uninstall Content Engine.exe" /currentuser',
        }
        with patch.object(deployment_acceptance, "powershell_json", return_value=installation) as query:
            self.assertEqual(deployment_acceptance.existing_installations(), [installation])
        script = query.call_args.args[0]
        self.assertIn("DisplayName -match", script)
        self.assertIn("Uninstall Content Engine.exe", script)

    def test_uninstaller_rejects_residual_application_files(self):
        from pathlib import Path
        import tempfile
        from types import SimpleNamespace

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "Uninstall Content Engine.exe").write_bytes(b"")
            (root / "resources").mkdir()
            (root / "resources" / "app.asar").write_bytes(b"locked")
            completed = SimpleNamespace(returncode=0, stdout="", stderr="")
            with patch.object(deployment_acceptance.subprocess, "run", return_value=completed), \
                    patch.object(deployment_acceptance.time, "sleep", return_value=None):
                with self.assertRaisesRegex(RuntimeError, "left application files"):
                    deployment_acceptance.run_uninstaller(root)


if __name__ == "__main__":
    unittest.main()
