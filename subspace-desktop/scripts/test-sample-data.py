#!/usr/bin/env python3
"""Checks that the capture fixtures tell the web app's sample data as it is.

It asks `subspace-web/scripts/serve-mock-api.ts` for every issue, decision,
document and pull request that the Fleet API, GitHub and IRC fixtures name
with `--sample-data`. Skipped before `mise run deps` in that project.
"""

import json
import re
import subprocess
import sys
import unittest
from datetime import timedelta
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parent))

import fleet_api_test_server
import irc_sample_conversation
from fleet_sample_data import EXAMPLE, FLEET_ID
from github_sample_data import MARSH, SAMPLE_TIME

WEB = Path(__file__).resolve().parents[2] / 'subspace-web'
KEY = re.compile(r'(?<![\w-])(?:D-\d{5}-(?:WEB|PLAT|MOB)|(?:WEB|PLAT|MOB)-(?:DOC-)?\d+)(?![\w-])')


@unittest.skipUnless((WEB / 'node_modules').exists(), "the web app's packages are not installed")
class SampleDataTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # mise gives Node to the web app's project, not to this one.
        cls.server = subprocess.Popen(['mise', 'exec', '--', 'node', 'scripts/serve-mock-api.ts', '--port', '0',
                                       '--fleet-api-url', 'http://127.0.0.1:9'],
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
        talk = irc_sample_conversation
        said = json.dumps([self.fleet.snapshot(), EXAMPLE.pool, EXAMPLE.activity, MARSH['PR_BODIES'], talk.TOPICS,
                           talk.LINES, talk.THREADS, talk.STATUS])
        named = set(KEY.findall(said))
        self.assertGreaterEqual(len(named), 15)
        for key in sorted(named):
            kind = 'decisions' if key.startswith('D-') else 'documents' if '-DOC-' in key else 'issues'
            with self.subTest(key=key):
                try:
                    self.read(f'{kind}/{key}')
                except HTTPError as error:
                    self.fail(f'The sample data has no {key} ({error.code}).')

    def test_pull_requests_say_the_same(self):
        ours = {f'{pr["repo"]}#{pr["number"]}': pr for pr in MARSH['PRS']}
        theirs = {}
        for item in self.read('resolve', {'references': list(ours)})['items']:
            self.assertEqual(item['status'], 'available', item['reference'])
            theirs[item['reference']] = item['pullRequest']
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

    def test_agents_run_on_the_model_that_the_web_app_names(self):
        theirs = {decision['madeByAgentModel'] for decision in self.read('decisions?limit=100')['items']} - {None}
        agents = [self.fleet.overview()['admiral']]
        for ship in self.fleet.ships:
            agents += [ship['captain'], *ship['crewMembers']]
        self.assertEqual({agent['model'] for agent in agents} | {EXAMPLE.activity.model}, theirs)


if __name__ == '__main__':
    unittest.main()
