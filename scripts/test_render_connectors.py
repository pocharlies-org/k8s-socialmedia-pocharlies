"""Tests for scripts/render-connectors.py — run: python3 -m unittest scripts/test_render_connectors.py"""
import copy
import importlib.util
import json
import unittest
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("render_connectors", HERE / "render-connectors.py")
rc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rc)

REGISTRY = json.loads(rc.REGISTRY.read_text(encoding="utf-8"))


def kinds(manifest):
    return sorted((d["kind"], d["metadata"]["name"]) for d in yaml.safe_load_all(manifest) if d)


class RenderConnectorsTest(unittest.TestCase):
    def test_deterministic(self):
        first = rc.render(copy.deepcopy(REGISTRY))
        second = rc.render(copy.deepcopy(REGISTRY))
        self.assertEqual(first, second)

    def test_checked_in_files_are_fresh(self):
        self.assertEqual(rc.main(["--check"]), 0)

    def test_runtime_registry_drops_deploy_only(self):
        _, runtime = rc.render(copy.deepcopy(REGISTRY))
        expected = [{k: v for k, v in a.items() if k != "deploy"} for a in REGISTRY]
        self.assertEqual(json.loads(runtime), expected)

    def test_new_whatsapp_account_renders_full_set(self):
        account = {
            "channel": "whatsapp",
            "accountId": "acme",
            "label": "WhatsApp acme",
            "connectorUrl": "http://whatsapp-connector-acme.whatsapp-mcp.svc.cluster.local:3001",
        }
        manifest, _ = rc.render([account])
        self.assertEqual(
            kinds(manifest),
            [
                ("Deployment", "whatsapp-connector-acme"),
                ("IngressRoute", "whatsapp-acme-lan"),
                ("PersistentVolumeClaim", "whatsapp-session-local-acme"),
                ("Service", "whatsapp-connector-acme"),
            ],
        )
        # INFRA-1702: the session lives on the connector's node, nothing to copy.
        pvc = next(d for d in yaml.safe_load_all(manifest) if d and d["kind"] == "PersistentVolumeClaim")
        self.assertEqual(pvc["spec"]["storageClassName"], "local-path-retain")
        self.assertEqual(pvc["metadata"]["annotations"]["argocd.argoproj.io/sync-options"], "Prune=false,Delete=false")
        dep = next(d for d in yaml.safe_load_all(manifest) if d and d["kind"] == "Deployment")
        self.assertNotIn("initContainers", dep["spec"]["template"]["spec"])
        env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
        self.assertEqual(env["CONNECTOR_ACCOUNT"], "acme")
        self.assertEqual(env["WA_QR_PUBLIC_URL"], "https://whatsapp-acme.lan.e-dani.com/qr/page")
        self.assertNotIn("ALLOW_WEB_RENEW", env)  # unauthenticated renew is opt-in
        # LAN: /api/public denied, /qr* and the whole host behind Keycloak (SKIRM-110).
        lan = next(d for d in yaml.safe_load_all(manifest) if d and d["kind"] == "IngressRoute")
        mws = {r["match"]: [m["name"] for m in r.get("middlewares", [])] for r in lan["spec"]["routes"]}
        host = "Host(`whatsapp-acme.lan.e-dani.com`)"
        self.assertEqual(mws[f"{host} && PathPrefix(`/api/public`)"], ["connector-public-api-deny"])
        self.assertEqual(mws[f"{host} && PathPrefix(`/qr`)"], ["sso-chain"])
        self.assertEqual(mws[host], ["sso-chain"])

    def test_migrate_from_pvc_copies_the_old_session_once(self):
        account = {
            "channel": "whatsapp",
            "accountId": "acme",
            "connectorUrl": "http://whatsapp-connector-acme.whatsapp-mcp.svc.cluster.local:3001",
            "deploy": {"migrateFromPvc": "whatsapp-session-data-acme"},
        }
        manifest, _ = rc.render([account])
        pod = next(d for d in yaml.safe_load_all(manifest) if d and d["kind"] == "Deployment")["spec"]["template"]["spec"]
        claims = {v["name"]: v["persistentVolumeClaim"] for v in pod["volumes"]}
        self.assertEqual(claims["legacy-session"], {"claimName": "whatsapp-session-data-acme", "readOnly": True})
        (init,) = pod["initContainers"]
        mounts = {m["mountPath"]: m["name"] for m in init["volumeMounts"]}
        self.assertEqual(mounts, {"/old": "legacy-session", "/new": "whatsapp-session-local-acme"})
        script = init["command"][-1]
        # The marker is the last step: a copy cut halfway is redone, never left half-done.
        self.assertTrue(script.startswith("set -e; [ -f /new/.migrated ] && exit 0;"))
        self.assertTrue(script.endswith("touch /new/.migrated"))

    def test_every_whatsapp_lan_host_is_behind_sso_chain(self):
        manifest, _ = rc.render(copy.deepcopy(REGISTRY))
        lans = [d for d in yaml.safe_load_all(manifest) if d and d["kind"] == "IngressRoute"]
        self.assertGreaterEqual(len(lans), 2)  # personal, professional (leila retirada 07-12)
        for lan in lans:
            hosts = {r["match"].split(" && ")[0] for r in lan["spec"]["routes"]}
            self.assertEqual(len(hosts), 1, lan["metadata"]["name"])
            by_match = {r["match"]: r.get("middlewares", []) for r in lan["spec"]["routes"]}
            host = hosts.pop()
            sso = [{"name": "sso-chain", "namespace": "keycloak"}]
            deny = [{"name": "connector-public-api-deny", "namespace": rc.NAMESPACE}]
            self.assertEqual(by_match[f"{host} && PathPrefix(`/api/public`)"], deny, lan["metadata"]["name"])
            self.assertEqual(by_match[f"{host} && PathPrefix(`/qr`)"], sso, lan["metadata"]["name"])
            self.assertEqual(by_match[host], sso, lan["metadata"]["name"])  # catch-all: /api/v1, /status

    def test_new_telegram_account_renders_pair(self):
        manifest, _ = rc.render([{"channel": "telegram", "accountId": "acme", "connectorUrl": None}])
        self.assertEqual(
            kinds(manifest),
            [
                ("Deployment", "telegram-connector-acme"),
                ("Deployment", "telegram-sync-acme"),
                ("Service", "telegram-connector-acme"),
                ("Service", "telegram-sync-acme"),
            ],
        )
        # DGX-1235 B2: the connector reaches telegram_send_attempts for keyed sends.
        dep = next(d for d in yaml.safe_load_all(manifest) if d and d["metadata"]["name"] == "telegram-connector-acme")
        env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
        self.assertIn("postgres-shared-rw.databases.svc.cluster.local", env["DATABASE_URL"])

    def test_disabled_and_instagram_render_nothing(self):
        manifest, _ = rc.render(
            [
                {"channel": "whatsapp", "accountId": "off", "enabled": False},
                {"channel": "telegram", "accountId": "off", "enabled": False},
                {"channel": "instagram", "accountId": "ig", "namespace": "personal"},
            ]
        )
        self.assertEqual(kinds(manifest), [])

    def test_connector_url_must_match_generated_service(self):
        with self.assertRaises(SystemExit):
            rc.render([{"channel": "whatsapp", "accountId": "acme", "connectorUrl": "http://elsewhere:3001"}])


if __name__ == "__main__":
    unittest.main()
