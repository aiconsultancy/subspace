"""Regression checks for fleet history collection and officer access."""

from pathlib import Path
import sys
import tempfile
import tomllib
import unittest
from unittest.mock import patch

INSTALLER = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(INSTALLER / "lib"), str(INSTALLER / "vm")]
import agentsview  # noqa: E402
import runtime  # noqa: E402
import people  # noqa: E402
import fleet_setup  # noqa: E402
from fixture import firewall_names, firewall_users, passwd  # noqa: E402


class AgentsViewTests(unittest.TestCase):
    def test_writer_and_reader_must_be_distinct_on_the_same_database(self):
        writer = "postgresql://writer:secret@example.com:5432/agentsview?sslmode=verify-full"
        reader = "postgresql://reader:secret@example.com/agentsview?sslmode=verify-full"
        self.assertEqual(agentsview.postgres_urls(writer, reader), (writer, reader))
        for bad in (writer, reader.replace("example.com", "elsewhere.example.com"),
                    reader.replace("agentsview?", "ergo_history?"), reader + "&dbname=ergo_history",
                    reader + "&sslrootcert=/root/private-ca.pem"):
            with self.subTest(bad=bad), self.assertRaises(agentsview.Invalid):
                agentsview.postgres_urls(writer, bad)

    def test_bundled_database_is_the_default_for_local_postgresql_irc(self):
        answers = {"irc": "local", "api": True}
        self.assertTrue(fleet_setup.managed_agentsview(answers))
        for override in ({"irc": "remote"}, {"api": False}, {"agentsview": False},
                         {"databaseUrlFile": "/root/api"}, {"agentsviewDatabaseUrlFile": "/root/writer"}):
            self.assertFalse(fleet_setup.managed_agentsview({**answers, **override}))

    def test_officer_tools_only_reach_the_postgresql_reader(self):
        cfg = {"agentsview": {"enabled": True, "readerUrl": "fixture-only", "historyPort": 8086}}
        self.assertTrue(runtime.officer_history_enabled(cfg))
        command = runtime.history_mcp(cfg)
        self.assertEqual(command[-2:], ["--server", "http://127.0.0.1:8086"])
        self.assertNotIn(cfg["agentsview"]["readerUrl"], " ".join(command))
        self.assertFalse(runtime.officer_history_enabled({"agentsview": {"enabled": True}}))

    def test_installed_firewall_allows_reader_to_probe_only_its_own_listener(self):
        cfg = {
            "agentsview": {"enabled": True, "readerUrl": "fixture", "port": 8080, "historyPort": 8086},
            "dashboard": {"port": 8070}, "proxy": {"port": 8317}, "stargate": {"api": None},
            "operators": ["operator"], "members": [{"id": "example", "harness": {"type": "opencode"}}],
            "irc": {"mode": "remote"}, "agentEgress": [], "mockupPreviews": {"enabled": False},
            "officerCode": None, "engineer": None, "sites": [],
        }
        uids = {"operator": 1000, runtime.VIEW: 701, runtime.VIEW_READER: 702,
                "ss-example": 703, runtime.GATEWAY: 704}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "identity").mkdir()
            with patch.object(runtime, "STATE", root), patch.object(runtime, "write") as write, passwd(uids), \
                    patch.object(runtime.network, "resolvers", return_value=[]):
                users = firewall_users(cfg)
                inputs = people.inputs(cfg, {name: uids[name] for name in firewall_names(users)})
                hosts = people.resolve(inputs, state=runtime.STATE, strict=True, accounts=people.Accounts())
                runtime.render_firewall(cfg, {}, hosts, people.operator_uids(cfg["operators"], people.Accounts()), users)
        rules = write.call_args_list[0].args[1]
        self.assertIn("dport 8080 meta skuid != { 0, 701, 1000 }", rules)
        self.assertIn("dport 8086 meta skuid != { 0, 702, 703, 1000 }", rules)
        self.assertIn('iifname != "lo" tcp dport { 8070, 8080, 8086, 8317 } reject', rules)

    def test_source_update_preserves_auth_and_embedding_settings(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / "config.toml"
            config.write_text('auth_token = "fixture"\n[agents.opencode]\n"dirs" = [\n  "old",\n]\n'
                              '[vector]\nenabled = true\n[vector.embeddings]\nmodel = "fixture"\n')
            runtime.configure_view(config, agentsview.source_config("opencode", ["new"])
                                   + agentsview.source_config("claude", ["other"]))
            text = config.read_text()
            self.assertIn('auth_token = "fixture"', text)
            self.assertIn('[agents.opencode]\ndirs = ["new"]', text)
            self.assertIn('[agents.claude]\ndirs = ["other"]', text)
            self.assertEqual(runtime.reader_config(config).rstrip() + "\n", '[vector]\nenabled = true\n'
                             '[vector.embeddings]\nmodel = "fixture"\n')

    def test_source_update_reads_the_config_as_agentsview_rewrites_it(self):
        # On its first start AgentsView adds its secrets and writes the whole file back through its TOML encoder,
        # which indents nested tables. Adding a captain must still update the sources it lists.
        rewritten = ('auth_token = "fixture"\ncursor_secret = "fixture"\n\n[agents]\n'
                     '  [agents.claude]\n    dirs = ["/srv/claude"]\n'
                     '  [agents.opencode]\n    dirs = ["/srv/atlas", "/srv/ouzel"]\n\n'
                     '[vector]\n  enabled = true\n  [vector.embeddings]\n    model = "fixture"\n')
        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / "config.toml"
            config.write_text(rewritten)
            runtime.configure_view(config, agentsview.source_config("opencode", ["/srv/atlas", "/srv/lark"])
                                   + agentsview.source_config("claude", ["/srv/claude", "/srv/lark-claude"]))
            settings = tomllib.loads(config.read_text())
            self.assertEqual(settings["agents"], {"claude": {"dirs": ["/srv/claude", "/srv/lark-claude"]},
                                                  "opencode": {"dirs": ["/srv/atlas", "/srv/lark"]}})
            self.assertEqual((settings["auth_token"], settings["cursor_secret"]), ("fixture", "fixture"))
            self.assertEqual(settings["vector"], {"enabled": True, "embeddings": {"model": "fixture"}})
            self.assertEqual(tomllib.loads(runtime.reader_config(config)), {"vector": settings["vector"]})
            self.assertIn('  [agents.opencode]\n    dirs = ["/srv/atlas", "/srv/lark"]\n', config.read_text())

    def test_source_update_stops_at_an_indented_table(self):
        # A source table with no dirs of its own gets them, and the indented table after it keeps its own.
        for header in ("  [agents.claude]", '[ agents . "claude" ]', '[agents."cl\\u0061ude"]'):
            with self.subTest(header=header), tempfile.TemporaryDirectory() as tmp:
                config = Path(tmp) / "config.toml"
                config.write_text(f'[agents]\n{header}\n    enabled = true\n  [agents.opencode]\n    dirs = ["old"]\n')
                runtime.configure_view(config, agentsview.source_config("opencode", ["old"])
                                       + agentsview.source_config("claude", ["new"]))
                self.assertEqual(tomllib.loads(config.read_text())["agents"],
                                 {"claude": {"enabled": True, "dirs": ["new"]}, "opencode": {"dirs": ["old"]}})

    def test_source_update_reads_past_tables_and_dirs_inside_values(self):
        # A "[" line or "dirs =" inside a multiline string or array is part of a value, not a table or the sources.
        values = ('notes = """\n  [notes]\ndirs = ["not this"]\n"""\n'
                  "grid = [\n  [1],\n  [2]\n]\n")
        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / "config.toml"
            config.write_text(f'[agents.opencode]\n{values}dirs = ["old"]\n[vector]\nenabled = true\n')
            runtime.configure_view(config, agentsview.source_config("opencode", ["new"]))
            self.assertEqual(config.read_text(),
                             f'[agents.opencode]\n{values}dirs = ["new"]\n[vector]\nenabled = true\n')

    def test_reader_copies_only_the_vector_tables_however_they_are_laid_out(self):
        vector = '[vector]\nenabled = true\n  [vector.embeddings]\n  model = "fixture"\n'
        for layout in (vector + '  [agents.opencode]\n  dirs = ["/srv/atlas"]\n',
                       '[agents.opencode]\ndirs = ["/srv/atlas"]\n' + vector.replace("[vector]", "  [vector]")):
            with self.subTest(layout=layout), tempfile.TemporaryDirectory() as tmp:
                config = Path(tmp) / "config.toml"
                config.write_text(layout)
                self.assertEqual(tomllib.loads(runtime.reader_config(config)),
                                 {"vector": {"enabled": True, "embeddings": {"model": "fixture"}}})

    def test_source_update_refuses_sources_it_cannot_find_a_table_for(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / "config.toml"
            config.write_text('[agents]\nopencode = { dirs = ["old"] }\n')
            with self.assertRaisesRegex(runtime.Invalid, r"Update the custom \[agents.opencode\] dirs"):
                runtime.configure_view(config, agentsview.source_config("opencode", ["new"]))
            self.assertEqual(config.read_text(), '[agents]\nopencode = { dirs = ["old"] }\n')

    def test_transcript_mirror_keeps_the_session_layout_and_refreshes_new_turns(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project = root / "home/gateway/officer/registration/claude/projects/example"
            project.mkdir(parents=True)
            source = project / "record.jsonl"
            source.write_text("first turn\n")
            archive = root / "archive"
            archive.mkdir()
            with patch.object(agentsview.os, "umask"):
                agentsview.mirror_claude(root / "home", archive)
                copied, = archive.rglob("record.jsonl")
                self.assertEqual(copied.read_text(), "first turn\n")
                source.write_text("first turn\nsecond turn\n")
                agentsview.mirror_claude(root / "home", archive)
                self.assertEqual(copied.read_text(), source.read_text())
                source.write_text("first turn\n")
                agentsview.mirror_claude(root / "home", archive)
            self.assertEqual(copied.read_text(), "first turn\nsecond turn\n")
            self.assertEqual(copied.stat().st_mode & 0o777, 0o640)

    def test_reader_checks_schema_access_and_trusts_no_writer_login(self):
        url = "postgresql://reader:fixture@example.com/agentsview?sslmode=verify-full"
        self.assertEqual(agentsview.read_only_url(url), url + "&default_transaction_read_only=on")
        with patch("postgres_check.Connection") as connect:
            connect.return_value.query.return_value = [["f", "t"]]
            with self.assertRaisesRegex(agentsview.Invalid, "needs USAGE"):
                agentsview.check_reader(url)

    def test_reader_refuses_a_role_with_any_write_privilege(self):
        with patch("postgres_check.Connection") as connect:
            connect.return_value.query.return_value = [["t", "f"]]
            with self.assertRaisesRegex(agentsview.Invalid, "write or role privileges"):
                agentsview.check_reader("postgresql://reader:fixture@example.com/agentsview?sslmode=verify-full")
            connect.return_value.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
