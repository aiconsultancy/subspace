#!/usr/bin/env python3
"""Checks the conversations that the IRC fixture plays, and that the capture
fixtures tell the web app's sample data as it is.

For that it asks `subspace-web/scripts/serve-mock-api.ts` for every issue,
decision, document and pull request that the Fleet API, GitHub and IRC
fixtures name with `--sample-data`. Skipped before `mise run deps` in that
project.
"""

import importlib.util
import itertools
import json
import re
import socket
import subprocess
import sys
import threading
import unittest
from dataclasses import asdict
from datetime import datetime, timedelta
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

SCRIPTS = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS))

import fleet_api_test_server
from fleet_sample_data import EXAMPLE, FLEET_ID
from github_sample_data import MARSH, SAMPLE_TIME
from irc_aurora_conversation import AURORA
from irc_sample_conversation import SAMPLE

IRC_FIXTURE = SCRIPTS / 'irc-history-fixture.py'
WEB = SCRIPTS.parents[1] / 'subspace-web'
KEY = re.compile(r'(?<![\w-])(?:D-\d{5}-(?:WEB|PLAT|MOB)|(?:WEB|PLAT|MOB)-(?:DOC-)?\d+)(?![\w-])')


class IrcFixtureTests(unittest.TestCase):
    def test_only_people_and_agents_who_are_there_speak(self):
        for talk in (AURORA, SAMPLE):
            replies = [reply for thread in talk.threads for reply in thread.replies]
            said = talk.lines + talk.late + talk.comms + talk.repeats + talk.late_repeats
            nicks = {nick for nick, *_ in (*said, *replies)} | {nick for _, nick, _ in talk.reactions}
            self.assertLessEqual(nicks | {talk.captain, talk.asker} | set(talk.ship_channels), set(talk.speakers))
            for nick in nicks:
                self.assertIn(talk.channel, talk.channels_for(nick), nick)
            self.assertEqual(talk.ship_channels[talk.captain], talk.channel)
            self.assertLess(max(index for index, _, _ in talk.reactions), len(talk.lines))

    def test_the_sample_data_refuses_what_its_conversation_lacks(self):
        flags = ['--late-after', '1', '--comms', '--repeats', '--attributed', '--decision']
        result = subprocess.run([sys.executable, '-B', IRC_FIXTURE, '--sample-data', *flags], capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn('has nothing for --late-after, --comms, --repeats, --attributed, --decision', result.stderr)

    def test_the_fixture_waits_for_a_server_that_is_still_starting(self):
        spec = importlib.util.spec_from_file_location('irc_history_fixture', IRC_FIXTURE)
        fixture = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(fixture)
        with socket.socket() as server:
            server.bind(('127.0.0.1', 0))
            starting = threading.Timer(0.5, server.listen)
            starting.start()
            self.addCleanup(starting.join)
            fixture.dial(f'127.0.0.1:{server.getsockname()[1]}').close()


@unittest.skipUnless((WEB / 'node_modules').exists(), "the web app's packages are not installed")
class SampleDataTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # mise gives Node to the web app's project, not to this one.
        cls.server = subprocess.Popen(['mise', 'exec', '--', 'node', 'scripts/serve-mock-api.ts', '--port', '0',
                                       '--fleet-irc-port', '16701', '--fleet-api-url', 'http://127.0.0.1:9'],
                                      cwd=WEB, stdout=subprocess.PIPE, text=True)
        cls.addClassCleanup(cls.stop)
        cls.origin = re.search(r'http://[\d.:]+', cls.server.stdout.readline())[0]
        cls.fleet = fleet_api_test_server.Fleet(story=EXAMPLE)

    @classmethod
    def stop(cls):
        cls.server.terminate()
        cls.server.wait()
        cls.server.stdout.close()

    def read(self, path, body=None):
        request = Request(f'{self.origin}/api/v1/{path}', data=body and json.dumps(body).encode(),
                          headers={'Authorization': 'Bearer fixture', 'Content-Type': 'application/json'})
        with urlopen(request, timeout=30) as response:
            return json.load(response)

    def test_every_record_named_exists(self):
        said = json.dumps([self.fleet.snapshot(), EXAMPLE.activity, MARSH.pr_bodies, asdict(SAMPLE)])
        named = set(KEY.findall(said))
        self.assertGreaterEqual(len(named), 10)
        for key in sorted(named):
            kind = 'decisions' if key.startswith('D-') else 'documents' if '-DOC-' in key else 'issues'
            with self.subTest(key=key):
                try:
                    self.read(f'{kind}/{key}')
                except HTTPError as error:
                    self.fail(f'The sample data has no {key} ({error.code}).')

    def test_pull_requests_say_the_same(self):
        ours = {f'{pr["repo"]}#{pr["number"]}': pr for pr in MARSH.prs}
        theirs = {}
        for repo, first in itertools.product(MARSH.repos, (1, 51)):
            references = [f'{repo}#{number}' for number in range(first, first + 50)]
            found = self.read('resolve', {'references': references})['items']
            theirs |= {item['reference']: item['pullRequest'] for item in found
                       if item['status'] == 'available' and item['pullRequest']['state'] == 'open'}
        self.assertEqual(set(ours), set(theirs), 'the open pull requests')
        clock = (WEB / 'src/mocks/clock.ts').read_text()
        self.assertEqual(datetime.fromisoformat(re.search(r'sampleTime = "([^"]+)Z"', clock)[1] + '+00:00'), SAMPLE_TIME)
        reviews = {'APPROVED': 'approved', 'CHANGES_REQUESTED': 'changesRequested'}
        for reference, pr in ours.items():
            with self.subTest(pull_request=reference):
                updated = SAMPLE_TIME - timedelta(**pr['updated'])
                self.assertEqual(
                    [theirs[reference][key] for key in
                     ('title', 'headBranch', 'authorLogin', 'state', 'isDraft', 'review', 'githubUpdatedAt')],
                    [pr['title'], pr['head'], pr['author'], 'open', pr['draft'], reviews.get(pr['review']),
                     updated.strftime('%Y-%m-%dT%H:%M:%SZ')])
        checkouts = [row for ship in self.fleet.ships for member in ship['crewMembers'] for row in member['contexts']]
        for row in checkouts:
            shown, pr = row['pullRequest'], ours[f'{row["git"]["repository"]}#{row["pullRequest"]["number"]}']
            self.assertEqual((shown['title'], shown['state'], row['git']['branch']), (pr['title'], 'open', pr['head']))

    def test_the_fleet_is_the_one_the_directory_lists(self):
        listed = next(fleet for fleet in self.read('fleets')['items'] if fleet['id'] == FLEET_ID)
        self.assertEqual(listed['fleetApiUrl'], 'http://127.0.0.1:9')
        overview = self.fleet.overview()
        officers = {(overview['admiral']['id'], overview['admiral']['name'], None)} | {
            (ship['id'], ship['captain']['name'], ship['name']) for ship in overview['ships']}
        self.assertEqual((overview['name'], officers),
                         (listed['name'], {(agent['ircNick'], agent['name'], agent['ship']) for agent in listed['agents']}))

    def test_the_channels_are_the_example_fleets(self):
        fleet = next(fleet for fleet in self.read('fleets')['items'] if fleet['id'] == FLEET_ID)
        self.assertEqual((fleet['ircHost'], fleet['ircPort']), ('127.0.0.1', 16701))
        captains = {agent['ircNick']: agent['shipChannel'] for agent in fleet['agents'] if agent['shipChannel']}
        self.assertEqual(SAMPLE.ship_channels, captains)
        self.assertEqual(set(SAMPLE.topics), {fleet['starbaseChannel'], fleet['commandChannel'], *captains.values()})
        agents = {nick for nick in SAMPLE.speakers if SAMPLE.is_agent(nick)}
        self.assertEqual(agents, {agent['ircNick'] for agent in fleet['agents']})

    def test_the_people_are_in_the_data(self):
        people = {person['displayName'].split()[0].lower() for person in self.read('users?limit=100')['items']}
        self.assertLessEqual({nick for nick in SAMPLE.speakers if not SAMPLE.is_agent(nick)}, people)

    def test_agents_run_on_the_model_that_the_web_app_names(self):
        theirs = {decision['madeByAgentModel'] for decision in self.read('decisions?limit=100')['items']} - {None}
        agents = [self.fleet.overview()['admiral']]
        for ship in self.fleet.ships:
            agents += [ship['captain'], *ship['crewMembers']]
        self.assertEqual({agent['model'] for agent in agents} | {EXAMPLE.activity.model}, theirs)


if __name__ == '__main__':
    unittest.main()
