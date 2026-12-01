"""Tests for tools/build_events_map.py: the map's attacks-only data file."""
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('build_events_map', 'tools/build_events_map.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / 'tools') not in sys.path:
    sys.path.insert(0, str(ROOT / 'tools'))
import daily_publication_audit as audit  # noqa: E402


def event(event_id, **fields):
    return {'id': event_id, 'published': '2026-09-29T08:00:00Z', 'title': f'Event {event_id}', **fields}


def sample_database():
    return {
        'last_updated': '2026-09-30T10:00:00Z',
        'trend_summary': {'overview': 'whole-database 24h assessment'},
        'events': [
            event('attack', primary_event_type='ATTACK', is_attack=True, category='Attacks', related_articles=[1]),
            event('attack-not-flagged', primary_event_type='ATTACK', is_attack=False, category='Attacks'),
            event('attempt', primary_event_type='ATTEMPTED_ATTACK', category='Attacks'),
            event('plot', primary_event_type='DISRUPTED_PLOT', category='Counter Terrorism Action'),
            event('arrest', primary_event_type='ARREST', category='Arrests'),
            event('piracy', primary_event_type='PIRACY', category='Maritime Piracy'),
            event('legacy-attack', categories=['Attacks', 'Weapons']),
            event('legacy-arrest', category='Arrests'),
            event('unlocated-attack', primary_event_type='ATTACK', is_attack=True, excluded_from_map=True),
        ],
    }


class MapAttackTests(unittest.TestCase):
    def test_keeps_executed_attempted_and_foiled_attacks_only(self):
        output = m.build_map(sample_database(), ['related_articles'])
        self.assertEqual(
            [e['id'] for e in output['events']],
            ['attack', 'attempt', 'plot', 'legacy-attack', 'unlocated-attack'],
        )

    def test_unlocated_attacks_stay_for_the_header_counts(self):
        output = m.build_map(sample_database(), [])
        unlocated = [e for e in output['events'] if e['id'] == 'unlocated-attack']
        self.assertEqual(len(unlocated), 1)
        self.assertIs(unlocated[0]['excluded_from_map'], True)
        self.assertNotIn('unlocated-attack', [e['id'] for e in output['recent_events']])

    def test_attack_type_without_the_is_attack_flag_is_not_shown(self):
        self.assertFalse(m.is_map_attack({'primary_event_type': 'ATTACK', 'is_attack': False}))
        self.assertFalse(m.is_map_attack({'primary_event_type': 'attack'}))

    def test_legacy_records_fall_back_to_the_attacks_category(self):
        self.assertTrue(m.is_map_attack({'category': 'Attacks'}))
        self.assertFalse(m.is_map_attack({'category': 'Maritime Piracy'}))

    def test_bookkeeping_fields_are_stripped_like_events_lite(self):
        output = m.build_map(sample_database(), ['related_articles'])
        self.assertNotIn('related_articles', output['events'][0])

    def test_top_level_keys_are_kept_for_the_24h_panel(self):
        output = m.build_map(sample_database(), ['related_articles'])
        self.assertEqual(output['trend_summary'], {'overview': 'whole-database 24h assessment'})

    def test_database_summary_counts_every_visible_category(self):
        summary = m.build_map(sample_database(), [])['database_summary']
        self.assertEqual(summary['total_events'], 8)
        self.assertEqual(summary['by_category']['Arrests'], 2)
        self.assertEqual(summary['by_category']['Maritime Piracy'], 1)

    def test_recent_events_keep_other_categories_of_the_last_days_only(self):
        database = sample_database()
        database['events'].append(event('old-arrest', primary_event_type='ARREST', published='2026-03-20T08:00:00Z'))
        database['events'].append(event('arrest20', primary_event_type='ARREST', published='2026-09-10T08:00:00Z'))
        now = datetime(2026, 9, 30, 12, tzinfo=timezone.utc)
        output = m.build_map(database, ['related_articles'], now=now)
        self.assertEqual(
            [e['id'] for e in output['recent_events']],
            ['attack-not-flagged', 'arrest', 'piracy', 'legacy-arrest', 'arrest20'],
        )
        self.assertEqual(output['map']['recent_events_days'], m.RECENT_DAYS)

    def test_four_month_context_keeps_every_category_and_radnuc_metadata(self):
        database = sample_database()
        for ident, kind, category, published in (
            ('radnuc60', 'CBRN', 'CBRN', '2026-08-01T08:00:00Z'),
            ('arrest89', 'ARREST', 'Arrests', '2026-07-03T08:00:00Z'),
            ('too-old', 'CBRN', 'CBRN', '2026-03-01T08:00:00Z'),
        ):
            database['events'].append(event(ident, primary_event_type=kind, category=category,
                published=published, cbrn_subgroups=['RADNUC']))
        output = m.build_map(database, [], now=datetime(2026, 9, 30, 12, tzinfo=timezone.utc))
        ids = [e['id'] for e in output['recent_events']]
        self.assertIn('radnuc60', ids)
        self.assertIn('arrest89', ids)
        self.assertNotIn('too-old', ids)
        self.assertEqual(next(e for e in output['recent_events'] if e['id'] == 'radnuc60')['cbrn_subgroups'], ['RADNUC'])
        m.validate(output, database)

    def test_older_events_cited_by_key_developments_are_kept(self):
        database = sample_database()
        database['trend_summary'] = {'developments': [{'event_id': 'old-arrest'}, {'event_id': 'attack'}, {'title': 'no id'}]}
        database['events'].append(event('old-arrest', primary_event_type='ARREST', published='2026-03-20T08:00:00Z'))
        database['events'].append(event('old-piracy', primary_event_type='PIRACY', published='2026-03-20T08:00:00Z'))
        now = datetime(2026, 9, 30, 12, tzinfo=timezone.utc)
        output = m.build_map(database, [], now=now)
        recent_ids = [e['id'] for e in output['recent_events']]
        self.assertIn('old-arrest', recent_ids)
        self.assertNotIn('old-piracy', recent_ids)
        # An attack stays in events only, never duplicated into recent_events.
        self.assertNotIn('attack', recent_ids)
        m.validate(output, database)

    def test_four_month_payload_includes_all_categories_and_event_types(self):
        now = datetime(2026, 10, 8, 12, tzinfo=timezone.utc)
        topics = [
            ('ATTACK', 'Attacks'), ('ATTEMPTED_ATTACK', 'Attacks'),
            ('DISRUPTED_PLOT', 'Counter Terrorism Action'),
            ('CT_OPERATION', 'Counter Terrorism Action'), ('ARREST', 'Arrests'),
            ('FINANCING', 'Terrorist Financing'),
            ('WEAPONS', 'Weapons'), ('PIRACY', 'Maritime Piracy'),
            ('ONLINE_CYBER_AI', 'Online / Cyber / AI'), ('CBRN', 'CBRN'),
            ('OTHER_CT', 'Radiological/Nuclear'),
            ('OTHER_CT', 'Chemicals and Explosives'),
            ('OTHER_CT', 'Biological Terrorism'),
        ]
        records = [event(str(i), primary_event_type=kind, category=category,
                         is_attack=kind == 'ATTACK',
                         published=(now - timedelta(days=119)).isoformat())
                   for i, (kind, category) in enumerate(topics)]
        records += [event('boundary', primary_event_type='ARREST', category='Arrests',
                          published=(now - timedelta(days=120)).isoformat()),
                    event('expired', primary_event_type='ARREST', category='Arrests',
                          published=(now - timedelta(days=122)).isoformat())]
        db = {'events': records}
        output = m.build_map(db, [], now=now)
        ids = [e['id'] for e in output['events'] + output['recent_events']]
        self.assertEqual(set(ids), {str(i) for i in range(len(topics))} | {'boundary'})
        self.assertEqual(len(ids), len(set(ids)), 'No attack duplicated as context')
        self.assertEqual(output['map']['recent_events_days'], 121)
        m.validate(output, db)

    def test_retired_judicial_records_are_filtered_under_all_topics(self):
        database = sample_database()
        database['events'] += [
            event('court-radnuc', primary_event_type='JUDICIAL', category='Radiological/Nuclear'),
            event('court-bio', primary_event_type='JUDICIAL', category='Biological Terrorism'),
            event('legacy-court', primary_event_type='OTHER_CT', category='Legal / Judicial'),
            event('actual-arrest', primary_event_type='ARREST', categories=['Arrests', 'Legal / Judicial']),
        ]
        output = m.build_map(database, [], now=datetime(2026, 9, 30, 12, tzinfo=timezone.utc))
        all_records = output['events'] + output['recent_events']
        ids = {record['id'] for record in all_records}
        self.assertFalse(ids & {'court-radnuc', 'court-bio', 'legacy-court'})
        self.assertIn('actual-arrest', ids)
        self.assertEqual(next(record for record in all_records if record['id'] == 'actual-arrest')['categories'], ['Arrests'])
        self.assertEqual(output['map']['retired_judicial_count'], 3)
        self.assertNotIn('Legal / Judicial', output['database_summary']['by_category'])
        self.assertEqual(output['database_summary']['total_events'], 9)
        m.validate(output, database)

    def test_validator_rejects_judicial_context_injected_after_build(self):
        database = sample_database()
        output = m.build_map(database, [])
        output['recent_events'].append(event('court', primary_event_type='JUDICIAL', category='Radiological/Nuclear'))
        with self.assertRaises(ValueError):
            m.validate(output, database)

    def test_validate_rejects_an_attack_among_recent_events(self):
        database = sample_database()
        output = m.build_map(database, [])
        output['recent_events'].append(event('attack-copy', primary_event_type='ATTACK', is_attack=True))
        with self.assertRaises(ValueError):
            m.validate(output, database)

    def test_validate_accepts_the_output_and_detects_a_foreign_event(self):
        database = sample_database()
        output = m.build_map(database, [])
        m.validate(output, database)
        output['events'].append(event('intruder', primary_event_type='ARREST'))
        with self.assertRaises(ValueError):
            m.validate(output, database)

    def test_cli_writes_a_compact_file_and_refuses_an_empty_database(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / 'events.json'
            target = Path(tmp) / 'events-map.json'
            source.write_text(json.dumps(sample_database()), encoding='utf-8')
            self.assertEqual(m.main(['--input', str(source), '--output', str(target)]), 0)
            written = json.loads(target.read_text(encoding='utf-8'))
            self.assertEqual(written['map']['format'], 'events-map-v1')
            self.assertEqual(len(written['events']), 5)

            source.write_text(json.dumps({'events': []}), encoding='utf-8')
            self.assertEqual(m.main(['--input', str(source), '--output', str(Path(tmp) / 'other.json')]), 1)


PARIS = {'latitude': 48.85, 'longitude': 2.35, 'location_precision': 'city'}
LYON = {'latitude': 45.76, 'longitude': 4.84, 'location_precision': 'city'}
UNLOCATED = {'latitude': None, 'longitude': None, 'location_precision': 'unlocated', 'excluded_from_map': True}


def attack(event_id, published='2026-09-29T08:00:00Z', incident='inc-1', update='INITIAL', place=PARIS, **fields):
    return event(event_id, primary_event_type='ATTACK', is_attack=True, category='Attacks', published=published,
                 incident_id=incident, update_type=update, **place, **fields)


class AttackPointTests(unittest.TestCase):
    now = datetime(2026, 10, 3, 12, tzinfo=timezone.utc)

    def build(self, *records):
        database = {'events': list(records)}
        output = m.build_map(database, [], now=self.now)
        m.validate(output, database)
        return output

    def points(self, *records):
        return [e['id'] for e in self.build(*records)['events']]

    def test_an_initial_with_its_follow_ups_is_one_point_even_when_they_came_first(self):
        self.assertEqual(self.points(
            attack('early-report', '2026-09-28T08:00:00Z', update='FOLLOW_UP'),
            attack('initial', '2026-09-29T08:00:00Z'),
            attack('reaction', '2026-09-30T08:00:00Z', update='OTHER_UPDATE'),
        ), ['initial'])

    def test_a_blank_update_type_counts_as_initial(self):
        self.assertEqual(self.points(
            attack('follow-up', '2026-09-28T08:00:00Z', update='FOLLOW_UP'),
            attack('legacy', '2026-09-29T08:00:00Z', update=''),
        ), ['legacy'])

    def test_an_incident_with_no_initial_keeps_its_earliest_record(self):
        self.assertEqual(self.points(
            attack('later', '2026-09-30T08:00:00Z', update='FOLLOW_UP'),
            attack('earliest', '2026-09-29T08:00:00Z', update='INVESTIGATION_UPDATE'),
        ), ['earliest'])

    def test_close_initials_are_one_point_and_far_apart_ones_are_two(self):
        self.assertEqual(self.points(
            attack('first', '2026-09-20T08:00:00Z'),
            attack('same-city-later', '2026-09-28T08:00:00Z'),
            attack('elsewhere-same-week', '2026-09-22T08:00:00Z', place=LYON),
        ), ['first'])
        self.assertEqual(self.points(
            attack('first', '2026-09-20T08:00:00Z'),
            attack('elsewhere-later', '2026-09-24T08:00:00Z', place=LYON),
        ), ['first', 'elsewhere-later'])

    def test_a_later_initial_must_be_far_from_every_point(self):
        self.assertEqual(self.points(
            attack('paris', '2026-09-20T08:00:00Z'),
            attack('lyon', '2026-09-24T08:00:00Z', place=LYON),
            attack('lyon-again', '2026-09-28T08:00:00Z', place=LYON),
        ), ['paris', 'lyon'])

    def test_an_unlocated_initial_cannot_split(self):
        self.assertEqual(self.points(
            attack('first', '2026-09-20T08:00:00Z'),
            attack('nowhere', '2026-09-28T08:00:00Z', place=UNLOCATED),
        ), ['first'])

    def test_a_follow_up_of_an_attack_of_an_earlier_year_gets_no_point(self):
        output = self.build(
            attack('coverage', '2026-09-29T08:00:00Z', incident='inc-old', update='FOLLOW_UP',
                   incident_anchor='Ataturk Airport attack 2016-06-28'),
            attack('this-year', '2026-09-29T08:00:00Z', incident='inc-new', update='FOLLOW_UP',
                   incident_anchor='Attack in Lyon 2026-09-20'),
        )
        self.assertEqual([e['id'] for e in output['events']], ['this-year'])
        self.assertEqual([e['id'] for e in output['recent_events']], ['coverage'])

    def test_an_old_year_never_removes_an_initial_or_the_incident_it_opened(self):
        self.assertEqual(self.points(
            attack('anniversary-labelled-initial', incident_anchor='Attack on 2016-06-28'),
        ), ['anniversary-labelled-initial'])
        self.assertEqual(self.points(
            attack('history', '2026-09-28T08:00:00Z', update='FOLLOW_UP', incident_anchor='Attack 2016'),
            attack('current', '2026-09-29T08:00:00Z', update='FOLLOW_UP', incident_anchor='Attack 2026'),
        ), ['current'])

    def test_an_unlocated_point_gives_way_to_a_located_record_initials_first(self):
        self.assertEqual(self.points(
            attack('no-place', '2026-09-28T08:00:00Z', place=UNLOCATED),
            attack('located-update', '2026-09-29T08:00:00Z', update='FOLLOW_UP'),
            attack('located-initial', '2026-09-30T08:00:00Z'),
        ), ['located-initial'])
        self.assertEqual(self.points(
            attack('no-place', '2026-09-28T08:00:00Z', place=UNLOCATED),
            attack('located-update', '2026-09-29T08:00:00Z', update='FOLLOW_UP'),
        ), ['located-update'])
        self.assertEqual(self.points(attack('no-place', place=UNLOCATED)), ['no-place'],
                         'An incident nobody could place still reaches the header')

    def test_a_historic_record_never_takes_over_an_unlocated_point(self):
        self.assertEqual(self.points(
            attack('no-place', '2026-09-28T08:00:00Z', place=UNLOCATED),
            attack('history', '2026-09-29T08:00:00Z', update='FOLLOW_UP', incident_anchor='Attack 2016'),
        ), ['no-place'])

    def test_one_incident_groups_executed_attempted_and_foiled_records(self):
        self.assertEqual(self.points(
            attack('attack'),
            event('attempt', primary_event_type='ATTEMPTED_ATTACK', incident_id='inc-1', update_type='FOLLOW_UP'),
            event('plot', primary_event_type='DISRUPTED_PLOT', incident_id='inc-1', update_type='FOLLOW_UP'),
        ), ['attack'])

    def test_records_without_an_incident_id_each_stay_a_point(self):
        self.assertEqual(self.points(attack('a', incident=''), attack('b', incident='', update='FOLLOW_UP')), ['a', 'b'])

    def test_flags_follow_list_positions_because_event_ids_repeat(self):
        records = [attack('dup', '2026-09-29T08:00:00Z', incident='inc-1'),
                   attack('dup', '2026-09-30T08:00:00Z', incident='inc-1', update='FOLLOW_UP'),
                   attack('dup', '2026-09-30T08:00:00Z', incident='inc-2')]
        self.assertEqual(m.attack_update_indexes(records), {1})

    def test_only_attack_records_are_flagged(self):
        database = {'events': [attack('attack'),
                               event('arrest', primary_event_type='ARREST', incident_id='inc-1', update_type='ARREST_UPDATE'),
                               event('claim', primary_event_type='ATTACK', is_attack=False, incident_id='inc-1')]}
        output = m.build_map(database, [], now=self.now)
        self.assertEqual([e['id'] for e in output['events']], ['attack'])
        self.assertEqual([e['id'] for e in output['recent_events']], ['arrest', 'claim'])
        self.assertFalse(any('attack_update' in e for e in output['events'] + output['recent_events']))

    def test_follow_ups_move_to_recent_events_with_the_flag_and_the_source_is_untouched(self):
        database = {'events': [attack('initial'), attack('follow-up', '2026-09-30T08:00:00Z', update='FOLLOW_UP',
                                                         related_articles=[1])]}
        output = m.build_map(database, ['related_articles'], now=self.now)
        self.assertEqual([e['id'] for e in output['events']], ['initial'])
        self.assertNotIn('attack_update', output['events'][0])
        moved = output['recent_events'][0]
        self.assertEqual(moved['id'], 'follow-up')
        self.assertIs(moved['attack_update'], True)
        self.assertNotIn('related_articles', moved)
        self.assertFalse(any('attack_update' in record for record in database['events']))
        self.assertFalse(m.is_map_attack(moved))
        m.validate(output, database)

    def test_an_old_attack_with_a_new_follow_up_stays_out_of_the_short_window(self):
        output = self.build(
            attack('old-initial', '2026-09-01T08:00:00Z'),
            attack('fresh-follow-up', '2026-10-03T08:00:00Z', update='FOLLOW_UP'),
        )
        point = output['events'][0]
        self.assertEqual((point['id'], point['published']), ('old-initial', '2026-09-01T08:00:00Z'))
        self.assertEqual([e['id'] for e in output['recent_events']], ['fresh-follow-up'])

    def test_old_follow_ups_leave_recent_events_unless_a_key_development_cites_them(self):
        records = [attack('initial', '2026-03-01T08:00:00Z'),
                   attack('old-update', '2026-03-02T08:00:00Z', update='FOLLOW_UP'),
                   attack('cited-update', '2026-03-03T08:00:00Z', update='FOLLOW_UP')]
        database = {'trend_summary': {'developments': [{'event_id': 'cited-update'}]}, 'events': records}
        output = m.build_map(database, [], now=self.now)
        self.assertEqual([e['id'] for e in output['recent_events']], ['cited-update'])
        m.validate(output, database)

    def test_retired_records_neither_group_nor_shift_the_flags(self):
        court = event('court', primary_event_type='JUDICIAL', incident_id='inc-1', update_type='INITIAL')
        output = self.build(court, attack('follow-up', update='FOLLOW_UP'),
                            attack('second', '2026-09-30T08:00:00Z', update='FOLLOW_UP'))
        self.assertEqual([e['id'] for e in output['events']], ['follow-up'])
        self.assertEqual([e['id'] for e in output['recent_events']], ['second'])

    def test_database_totals_stay_record_based(self):
        database = {'events': [attack('initial'), attack('follow-up', update='FOLLOW_UP')]}
        output = m.build_map(database, [], now=self.now)
        self.assertEqual(output['database_summary'], {'total_events': 2, 'by_category': {'Attacks': 2}})
        self.assertEqual(output['map']['source_event_count'], 2)

    def test_a_stale_stored_flag_is_ignored(self):
        output = self.build(attack('point', attack_update=True))
        self.assertEqual([e['id'] for e in output['events']], ['point'])
        self.assertNotIn('attack_update', output['events'][0])

    def test_validate_rejects_a_follow_up_among_the_points(self):
        database = {'events': [attack('initial'), attack('follow-up', update='FOLLOW_UP')]}
        output = m.build_map(database, [], now=self.now)
        output['events'], output['recent_events'] = output['recent_events'], output['events']
        with self.assertRaisesRegex(ValueError, 'follow-up'):
            m.validate(output, database)

    def test_validate_counts_points_not_attack_records(self):
        database = {'events': [attack('initial'), attack('follow-up', update='FOLLOW_UP')]}
        output = m.build_map(database, [], now=self.now)
        output['events'].append(attack('extra-point', incident='inc-1'))
        with self.assertRaisesRegex(ValueError, 'attack points'):
            m.validate(output, database)

    def test_validate_rejects_an_incident_that_lost_its_point(self):
        database = {'events': [attack('a', incident='inc-a'), attack('b', incident='inc-b')]}
        output = m.build_map(database, [], now=self.now)
        output['events'][1] = dict(output['events'][0])
        with self.assertRaisesRegex(ValueError, 'inc-b'):
            m.validate(output, database)

    def test_an_incident_of_historic_records_only_may_have_no_point(self):
        output = self.build(attack('history', update='FOLLOW_UP', incident_anchor='Attack 2016'), attack('other', incident='inc-2'))
        self.assertEqual([e['id'] for e in output['events']], ['other'])


def report(event_id, source, published='2026-10-15T09:17:00+00:00', incident=None, **fields):
    return attack(event_id, published, incident or 'inc-' + event_id, source=source, sources=[source], **fields)


class HeldReportTests(unittest.TestCase):
    """Re-dated archive articles (audit of 2026-11-05). Held records stay in the
    database; they leave the map and every count until a second outlet reports them."""
    now = datetime(2026, 10, 20, 12, tzinfo=timezone.utc)

    def build(self, *records):
        database = {'events': list(records)}
        output = m.build_map(database, [], now=self.now)
        m.validate(output, database)
        return output

    def test_a_sole_source_report_of_a_listed_outlet_is_no_point_and_is_not_counted(self):
        rawda = report('rawda', 'Orange Actualités', title='Au moins 235 morts dans un attentat en Égypte')
        output = self.build(report('other', 'Reuters'), rawda)
        self.assertEqual([e['id'] for e in output['events']], ['other'])
        self.assertEqual(output['recent_events'], [], 'The header counts read recent_events')
        self.assertEqual(output['database_summary']['total_events'], 2)
        self.assertEqual(m.held_indexes([rawda]), {0})
        self.assertNotIn('held_for_corroboration', rawda)

    def test_a_second_outlet_in_the_record_or_the_incident_releases_it(self):
        merged = attack('h7', '2026-10-15T09:17:00+00:00', source='Haber 7', sources=['Haber 7', 'TRT Haber'])
        self.assertEqual([e['id'] for e in self.build(merged)['events']], ['h7'])
        self.assertEqual([e['id'] for e in self.build(
            report('h7', 'Haber 7', incident='inc-1'),
            report('trt', 'TRT Haber', incident='inc-1', update='FOLLOW_UP'))['events']], ['h7'])

    def test_another_record_of_the_same_outlet_is_no_corroboration(self):
        output = self.build(report('first', 'Haber 7', incident='inc-1'),
                            report('second', 'Haber 7', incident='inc-1', update='FOLLOW_UP'),
                            report('unrelated', 'Reuters'))
        self.assertEqual([e['id'] for e in output['events']], ['unrelated'])

    def burst(self, source='verify-sy.com', stamp='2026-10-01T09:30:00+00:00', count=4):
        return [report(f'{source}-{n}', source, stamp, title=f'Headline {n}') for n in range(count)]

    def test_four_items_of_one_outlet_in_one_minute_are_a_re_index(self):
        output = self.build(*self.burst(), report('elsewhere', 'Reuters', '2026-10-01T09:31:00+00:00'))
        self.assertEqual([e['id'] for e in output['events']], ['elsewhere'])

    def test_three_items_are_not_and_a_query_repeating_one_article_is_not_a_second_item(self):
        self.assertEqual(len(self.build(*self.burst(count=3))['events']), 3)
        same = [report(f'copy-{n}', 'verify-sy.com', '2026-10-01T09:30:00+00:00', title='One headline') for n in range(6)]
        self.assertEqual(len(self.build(*same)['events']), 6)

    def test_folded_articles_count_towards_a_burst(self):
        records = self.burst(count=2)
        records[0]['related_articles'] = [
            {'title': f'Folded {n}', 'source': 'verify-sy.com', 'published': '2026-10-01T09:30:00+00:00'} for n in range(2)]
        self.assertEqual(self.build(*records)['events'], [])

    def test_a_stamp_on_the_hour_is_a_date_only_feed_not_a_burst(self):
        self.assertEqual(len(self.build(*self.burst('Daily Trust', '2026-09-04T07:00:00+00:00', 7))['events']), 7)

    def test_gdelt_crawl_times_are_not_an_outlets_stamp(self):
        records = self.burst('dw.com')
        for record in records:
            record['collector'] = 'GDELT DOC 2.0'
        self.assertEqual(len(self.build(*records)['events']), 4)

    def test_the_mark_set_at_ingest_holds_a_record_until_a_second_outlet_comes(self):
        marked = report('marked', 'Le Monde.fr', corroboration_hold='same_minute_burst')
        self.assertEqual(self.build(marked, report('other', 'Reuters'))['events'][0]['id'], 'other')
        marked['sources'] = ['Le Monde.fr', 'AFP']
        self.assertEqual(self.build(marked)['events'][0]['id'], 'marked')

    def test_held_records_of_other_types_leave_the_counts_too(self):
        afrin = dict(report('afrin', 'Haber 7'), primary_event_type='CT_OPERATION')
        database = {'events': [afrin, report('other', 'Reuters')]}
        self.assertNotIn('afrin', [e['id'] for e in m.build_map(database, [], now=self.now)['recent_events']])
        self.assertEqual(m.attack_update_indexes(database['events']), {0}, 'The Worker skips it')

    def test_a_key_development_citing_a_held_record_keeps_its_link(self):
        database = {'trend_summary': {'developments': [{'event_id': 'cited'}]},
                    'events': [report('cited', 'Haber 7'), report('other', 'Reuters')]}
        output = m.build_map(database, [], now=self.now)
        kept = output['recent_events'][0]
        self.assertEqual(kept['id'], 'cited')
        self.assertIs(kept['held_for_corroboration'], True)
        self.assertFalse(m.is_map_attack(kept))
        m.validate(output, database)


class HoaxTests(unittest.TestCase):
    now = datetime(2026, 10, 20, 12, tzinfo=timezone.utc)

    def test_a_hoax_is_no_attack_whatever_its_type(self):
        for fields in ({'primary_event_type': 'ATTACK', 'is_attack': True}, {'primary_event_type': 'DISRUPTED_PLOT'},
                       {'primary_event_type': 'ATTEMPTED_ATTACK'}, {'categories': ['Attacks']}):
            self.assertFalse(m.is_attack_record({**fields, 'reported_status': 'HOAX'}), fields)
            self.assertFalse(m.is_attack_record({**fields, 'reported_status': ' hoax '}), fields)
            self.assertTrue(m.is_attack_record({**fields, 'reported_status': 'THREAT'}), fields)

    def test_the_school_hoaxes_leave_the_map_and_the_counts_of_the_worker(self):
        hoax = attack('hoax', '2026-10-10T08:00:00Z', title='Schools in the UK, Hungary, and Serbia receive bomb threat hoaxes',
                      reported_status='HOAX')
        database = {'events': [hoax, attack('real', '2026-10-10T08:00:00Z', 'inc-2')]}
        output = m.build_map(database, [], now=self.now)
        m.validate(output, database)
        self.assertEqual([e['id'] for e in output['events']], ['real'])
        self.assertEqual([e['id'] for e in output['recent_events']], ['hoax'])
        self.assertIs(output['recent_events'][0]['attack_update'], True)

    def test_a_hoax_arrest_is_not_flagged_as_an_attack(self):
        self.assertEqual(m.attack_update_indexes([{'primary_event_type': 'ARREST', 'reported_status': 'HOAX'}]), set())


HOFHEIM = {'latitude': 50.09, 'longitude': 8.45, 'location_precision': 'city', 'country_code': 'DE'}
LEIPZIG = {'latitude': 51.34, 'longitude': 12.37, 'location_precision': 'city', 'country_code': 'DE'}
MANBIJ = {'latitude': 36.53, 'longitude': 37.95, 'location_precision': 'city', 'country_code': 'SY'}


class DuplicatePointTests(unittest.TestCase):
    """Two incident ids that consolidation left apart, from the audit of 2026-11-05."""
    now = datetime(2026, 10, 30, 12, tzinfo=timezone.utc)

    def points(self, *records):
        database = {'events': list(records)}
        output = m.build_map(database, [], now=self.now)
        m.validate(output, database)
        m.lite.validate(m.lite.build_lite(database, []), database)
        return [e['id'] for e in output['events']]

    def test_the_leipzig_fence_is_one_point(self):
        self.assertEqual(self.points(
            attack('first', '2026-10-18T08:00:00Z', 'inc-a', place=LEIPZIG, title='Car breaks through fence - Another attack on Leipzig airport?',
                   original_title='Auto durchbricht Zaun - wieder Angriff auf Flughafen Leipzig?'),
            attack('second', '2026-10-18T09:00:00Z', 'inc-b', place=LEIPZIG, title='Car breaches fence at Leipzig Airport, attack clarified',
                   original_title='Auto durchbricht Zaun am Flughafen Leipzig, Angriff aufgeklaert'),
        ), ['first'])

    def test_a_duplicate_keeps_its_record_and_its_flag(self):
        records = [attack('first', '2026-10-13T08:00:00Z', 'inc-a', place=LEIPZIG, title='Hostigamiento a la estacion del municipio de Silvia'),
                   attack('second', '2026-10-13T09:00:00Z', 'inc-b', place=LEIPZIG, title='Hostigamiento en el municipio de Silvia, Cauca')]
        output = m.build_map({'events': records}, [], now=self.now)
        self.assertEqual([e['id'] for e in output['recent_events']], ['second'])
        self.assertIs(output['recent_events'][0]['attack_update'], True)
        self.assertEqual(records[1]['incident_id'], 'inc-b')

    def test_a_city_point_outlives_an_earlier_region_point(self):
        sinaloa = {'latitude': 24.5085, 'longitude': -107.4604, 'location_precision': 'region', 'country_code': 'MX'}
        culiacan = {'latitude': 24.80209, 'longitude': -107.39421, 'location_precision': 'city', 'country_code': 'MX'}
        self.assertEqual(self.points(
            attack('region', '2026-10-27T21:44:41Z', 'inc-a', place=sinaloa, title='Former campaign office attacked in Sinaloa, Mexico',
                   original_title='Balean antigua casa de campaña de Rubén Rocha en Sinaloa'),
            attack('city', '2026-10-28T04:46:40Z', 'inc-b', place=culiacan, title='Building shot at in Culiacán',
                   original_title='Balean inmueble que habría sido casa de campaña de Rubén Rocha Moya en Culiacán'),
        ), ['city'])

    def test_a_place_in_two_scripts_is_not_three_words(self):
        self.assertEqual(self.points(
            attack('family', '2026-10-31T08:00:00Z', 'inc-a', place=MANBIJ, title='Man and son killed in Manbij, Syria', original_title='مقتل رجل وابنه في منبج'),
            attack('mine', '2026-10-29T08:00:00Z', 'inc-b', place=MANBIJ, title='Seven injured by a landmine explosion in the countryside of Manbij',
                   original_title='إصابة سبعة بانفجار لغم في ريف منبج'),
        ), ['family', 'mine'])

    def test_far_apart_or_days_apart_stay_two_points(self):
        title = 'Hostigamiento a la estacion del municipio de Silvia'
        self.assertEqual(self.points(attack('a', '2026-10-13T08:00:00Z', 'inc-a', place=LEIPZIG, title=title),
                                     attack('b', '2026-10-13T08:00:00Z', 'inc-b', place=HOFHEIM, title=title)), ['a', 'b'])
        self.assertEqual(self.points(attack('a', '2026-10-13T08:00:00Z', 'inc-a', place=LEIPZIG, title=title),
                                     attack('b', '2026-10-17T08:00:00Z', 'inc-b', place=LEIPZIG, title=title)), ['a', 'b'])

    def test_another_country_stays_a_second_point(self):
        title = 'Fires at Starlink antennas reported following sabotage'
        self.assertEqual(self.points(attack('a', '2026-10-14T08:00:00Z', 'inc-a', place=LEIPZIG, title=title),
                                     attack('b', '2026-10-14T08:00:00Z', 'inc-b', place={**LEIPZIG, 'country_code': 'PL'}, title=title)), ['a', 'b'])


AMMAN = {'latitude': 31.95, 'longitude': 35.93, 'location_precision': 'country_capital', 'city': 'Amman',
         'country_code': 'JO', 'location_method': 'ai_country_capital', 'location_confidence': 'high'}
KARAK = {'latitude': 31.18, 'longitude': 35.70, 'location_precision': 'city', 'city': 'Karak', 'country_code': 'JO',
         'location_method': 'source_name_geonames_correction', 'location_confidence': 'medium',
         'location_evidence': ['Karak']}


class SiblingLocationTests(unittest.TestCase):
    now = datetime(2026, 10, 30, 12, tzinfo=timezone.utc)

    def drawn(self, *records):
        database = {'events': list(records)}
        output = m.build_map(database, [], now=self.now)
        m.validate(output, database)
        return output['events'][0]

    def test_the_karak_church_attack_is_drawn_on_karak_not_on_amman(self):
        point = attack('funeral', '2026-10-23T08:00:00Z', place=AMMAN, title='Karak: Funeral shooting at a church')
        arrest = event('arrest', primary_event_type='ARREST', incident_id='inc-1', update_type='ARREST_UPDATE',
                       published='2026-10-24T08:00:00Z', **KARAK)
        drawn = self.drawn(point, arrest)
        self.assertEqual((drawn['latitude'], drawn['city'], drawn['location_precision']), (31.18, 'Karak', 'city'))
        self.assertEqual(drawn['location_from_record'], 'arrest')
        self.assertEqual(point['latitude'], 31.95, 'The stored record keeps its location')

    def test_the_lite_file_keeps_the_stored_location(self):
        database = {'events': [attack('funeral', place=AMMAN), attack('later', update='FOLLOW_UP', place=KARAK)]}
        lite = m.lite.build_lite(database, [])
        self.assertEqual(lite['events'][0]['latitude'], 31.95)
        m.lite.validate(lite, database)

    def test_a_sibling_in_another_country_lends_nothing(self):
        kirkuk = {**KARAK, 'latitude': 35.47, 'longitude': 44.39, 'city': 'Kirkuk', 'country_code': 'IQ'}
        self.assertEqual(self.drawn(attack('point', place=AMMAN), attack('false-merge', update='FOLLOW_UP', place=kirkuk))['city'], 'Amman')

    def test_siblings_must_agree_on_one_place(self):
        aqaba = {**KARAK, 'latitude': 29.53, 'longitude': 35.0, 'city': 'Aqaba'}
        self.assertEqual(self.drawn(attack('point', place=AMMAN), attack('a', update='FOLLOW_UP', place=KARAK),
                                    attack('b', update='FOLLOW_UP', place=aqaba))['city'], 'Amman')

    def test_two_spellings_of_one_town_agree_and_a_sibling_on_the_capital_itself_is_no_rival(self):
        al_karak = {**KARAK, 'latitude': 31.17, 'longitude': 35.71, 'city': 'Al-Karak'}
        amman_city = {**KARAK, 'latitude': 31.96, 'longitude': 35.94, 'city': 'Amman'}
        drawn = self.drawn(attack('point', place=AMMAN), attack('a', '2026-09-28T08:00:00Z', update='FOLLOW_UP', place=KARAK),
                           attack('b', update='FOLLOW_UP', place=al_karak), attack('c', update='FOLLOW_UP', place=amman_city))
        self.assertEqual(drawn['city'], 'Karak')

    def test_a_region_point_keeps_its_place_when_the_sibling_is_far(self):
        saxony = {'latitude': 51.05, 'longitude': 13.35, 'location_precision': 'region', 'region': 'Saxony', 'country_code': 'DE'}
        eschweiler = {'latitude': 50.82, 'longitude': 6.27, 'location_precision': 'city', 'city': 'Eschweiler', 'country_code': 'DE'}
        self.assertEqual(self.drawn(attack('point', place=saxony), attack('a', update='FOLLOW_UP', place=eschweiler))['region'], 'Saxony')

    def test_a_region_point_moves_to_a_city_of_that_region(self):
        kashmir = {'latitude': 34.0, 'longitude': 76.0, 'location_precision': 'region', 'region': 'Jammu and Kashmir', 'country_code': 'IN'}
        anantnag = {'latitude': 33.73, 'longitude': 75.15, 'location_precision': 'city', 'city': 'Anantnag', 'country_code': 'IN'}
        self.assertEqual(self.drawn(attack('point', place=kashmir), attack('a', update='FOLLOW_UP', place=anantnag))['city'], 'Anantnag')

    def test_a_city_point_and_a_doubtful_sibling_change_nothing(self):
        far = {**KARAK, 'latitude': 30.0, 'city': 'Maan'}
        self.assertEqual(self.drawn(attack('point', place=KARAK), attack('a', update='FOLLOW_UP', place=far))['city'], 'Karak')
        self.assertEqual(self.drawn(attack('point', place=AMMAN),
                                    attack('a', update='FOLLOW_UP', place=KARAK, geolocation_review_required=True))['city'], 'Amman')


MAP_ONLY = m.load_map_excluded()
# The listed fields attack_points.py reads to place points and hold reports: given
# real values below, so that the full rows are built as on the real database.
POINT_RULE_FIELDS = ('update_type', 'incident_anchor', 'country_code', 'sources', 'primary_source_published')


def days_ago(days):
    # The command line builds its window from the clock, so these records follow it.
    return (datetime.now(timezone.utc) - timedelta(days=days)).replace(microsecond=0).isoformat()


def full_record(event_id, published, place, **fields):
    """A record with every field of the map-only list, as events.json has them."""
    other = {name: f'{name} of {event_id}' for name in MAP_ONLY if name not in POINT_RULE_FIELDS}
    return {**other, 'id': event_id, 'published': published, 'primary_source_published': published,
            'title': f'Title of {event_id}', 'summary': f'Summary of {event_id}',
            'original_title': f'Original title of {event_id}', 'original_summary': f'Original summary of {event_id}',
            'url': f'https://news.example.test/{event_id}', 'related_articles': [{'title': 'Folded copy'}],
            **place, **fields}


def full_database():
    """A point drawn on its arrest's city, its follow-up, a held report the Situation
    brief cites, and a CT operation elsewhere."""
    paris = {'latitude': 48.85, 'longitude': 2.35, 'location_precision': 'city', 'city': 'Paris', 'country_code': 'FR'}
    church = dict(primary_event_type='ATTACK', is_attack=True, category='Attacks', incident_id='inc-karak',
                  incident_anchor='Funeral shooting at a church in Karak')
    return {
        'last_updated': days_ago(0),
        'trend_summary': {'overview': 'Situation brief', 'developments': [{'event_id': 'held'}]},
        'events': [
            full_record('point', days_ago(3), AMMAN, update_type='INITIAL', source='Reuters', sources=['Reuters'], **church),
            full_record('arrest', days_ago(2), KARAK, primary_event_type='ARREST', category='Arrests', incident_id='inc-karak',
                        update_type='ARREST_UPDATE', incident_anchor=church['incident_anchor'], source='AFP', sources=['AFP']),
            full_record('follow-up', days_ago(2), AMMAN, update_type='FOLLOW_UP', source='AFP', sources=['AFP'], **church),
            full_record('held', days_ago(1), KARAK, primary_event_type='ATTACK', is_attack=True, category='Attacks',
                        incident_id='inc-held', update_type='INITIAL', incident_anchor='Bomb in Karak',
                        source='Haber 7', sources=['Haber 7']),
            full_record('operation', days_ago(1), paris, primary_event_type='CT_OPERATION',
                        category='Counter Terrorism Action', incident_id='inc-paris', update_type='INITIAL',
                        incident_anchor='Raid in Paris', source='Le Monde', sources=['Le Monde']),
        ],
    }


class MapOnlyFieldTests(unittest.TestCase):
    """events-map.json leaves out, on top of events-lite.json's list, the fields only the
    Database panel, its exports and the reports read: they load events-lite.json."""

    def build(self, database, *options):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / 'events.json'
            target = Path(tmp) / 'events-map.json'
            source.write_text(json.dumps(database), encoding='utf-8')
            status = m.main(['--input', str(source), '--output', str(target), *options])
            return status, json.loads(target.read_text(encoding='utf-8')) if target.exists() else None

    def full_build(self, database):
        output = m.build_map(database, m.lite.load_excluded())
        m.validate(output, database)
        return output

    def test_the_map_file_leaves_out_exactly_the_listed_fields(self):
        database = full_database()
        full = self.full_build(database)
        status, written = self.build(database)
        self.assertEqual(status, 0)
        self.assertEqual([e['id'] for e in written['events']], ['point'])
        self.assertEqual([e['id'] for e in written['recent_events']], ['arrest', 'follow-up', 'held', 'operation'])
        for key in ('events', 'recent_events'):
            for before, after in zip(full[key], written[key]):
                self.assertTrue(set(MAP_ONLY) <= set(before), 'the full rows carry every listed field')
                self.assertEqual(after, {name: value for name, value in before.items() if name not in MAP_ONLY})
        self.assertEqual(written['map']['map_excluded_fields'], MAP_ONLY)
        self.assertEqual({k: v for k, v in written.items() if k not in ('events', 'recent_events', 'map')},
                         {k: v for k, v in full.items() if k not in ('events', 'recent_events', 'map')})

    def test_what_the_builder_the_gate_and_the_page_read_stays(self):
        _, written = self.build(full_database())
        point = written['events'][0]
        self.assertEqual((point['incident_id'], point['location_from_record'], point['city']), ('inc-karak', 'arrest', 'Karak'))
        held = next(e for e in written['recent_events'] if e['id'] == 'held')
        self.assertIs(held['held_for_corroboration'], True)
        self.assertIs(held['attack_update'], True)
        for row in written['events'] + written['recent_events']:
            # The popup, the heat and the piracy rules of the page read these.
            for name in ('summary', 'original_title', 'original_summary', 'url', 'source', 'published', 'title'):
                self.assertIn(name, row, name)

    def test_validate_checks_the_full_rows_before_the_list_is_applied(self):
        seen = []
        check = m.validate

        def spy(output, database):
            seen.append({name for row in output['events'] + output['recent_events'] for name in row})
            return check(output, database)

        with patch.object(m, 'validate', side_effect=spy):
            status, written = self.build(full_database())
        self.assertEqual(status, 0)
        self.assertEqual(len(seen), 1)
        self.assertTrue(set(MAP_ONLY) <= seen[0])
        self.assertFalse(set(MAP_ONLY) & {name for row in written['events'] + written['recent_events'] for name in row})

    def test_the_published_files_pass_the_publication_gate(self):
        # What .github/actions/build-events-lite runs: both builders, then the manifest.
        database = full_database()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            audit.write(root / 'events.json', database)
            audit.write(root / 'events-lite.json', m.lite.build_lite(database, m.lite.load_excluded()))
            self.assertEqual(m.main(['--input', str(root / 'events.json'), '--output', str(root / 'events-map.json')]), 0)
            with patch.object(audit, 'shrink_problems', return_value=[]):
                result = audit.manifest(root, root / 'publication-manifest.json')
            self.assertEqual(result['files']['events-map.json']['record_count'], 5)
            # The point is drawn on its arrest's city: without location_from_record the
            # gate compares it with its own coordinates and refuses the publication.
            mapped = audit.read(root / 'events-map.json')
            del mapped['events'][0]['location_from_record']
            audit.write(root / 'events-map.json', mapped)
            with patch.object(audit, 'shrink_problems', return_value=[]):
                with self.assertRaisesRegex(ValueError, 'Derived data differs: events-map.json/point/latitude'):
                    audit.manifest(root, root / 'publication-manifest.json')

    def test_the_list_never_names_what_validate_the_gate_or_the_page_reads(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'events-map-excluded-fields.json'
            for name in ('incident_id', 'location_from_record', 'attack_update', 'held_for_corroboration',
                         'id', 'published', 'title'):
                with self.subTest(name=name):
                    path.write_text(json.dumps(['sources', name]), encoding='utf-8')
                    with self.assertRaisesRegex(ValueError, name):
                        m.load_map_excluded(path)
            for broken in ([], ['sources', 'sources'], 'sources', ['sources', '']):
                with self.subTest(broken=broken):
                    path.write_text(json.dumps(broken), encoding='utf-8')
                    with self.assertRaises(ValueError):
                        m.load_map_excluded(path)

    def test_the_command_line_writes_nothing_with_a_broken_list(self):
        with tempfile.TemporaryDirectory() as tmp:
            broken = Path(tmp) / 'list.json'
            broken.write_text(json.dumps(['sources', 'incident_id']), encoding='utf-8')
            status, written = self.build(full_database(), '--map-excluded', str(broken))
        self.assertEqual(status, 1)
        self.assertIsNone(written)

    def test_no_map_code_reads_a_listed_field(self):
        # tests/events-map-fields.test.cjs proves it. A change to the list alone starts
        # these tests (python-tests.yml runs on tools/**) and no Node suite, so the proof
        # runs from here too.
        node = shutil.which('node')
        if node is None and not os.environ.get('GITHUB_ACTIONS'):
            self.skipTest('Node.js is not installed')
        self.assertIsNotNone(node, 'the proof that the map reads no listed field runs on Node.js')
        result = subprocess.run([node, '--test', 'tests/events-map-fields.test.cjs'], cwd=ROOT, capture_output=True,
                                text=True, encoding='utf-8', errors='replace', timeout=300)
        self.assertEqual(result.returncode, 0, result.stdout[-6000:] + result.stderr[-2000:])


class PageWindowTests(unittest.TestCase):
    def test_the_page_asks_for_the_window_the_builder_writes(self):
        # index.html falls back to the larger events-lite.json when the map file covers
        # fewer days than its own constant: the two must change in the same deploy.
        page = (ROOT / 'index.html').read_text(encoding='utf-8')
        self.assertEqual(re.findall(r'\bconst MAP_RECENT_EVENT_DAYS = (\d+);', page), [str(m.RECENT_DAYS)])

    def test_the_window_is_the_retention_plus_a_day(self):
        # The map file holds the other categories of the whole database (the map's
        # longest period), plus a day of slack between two publications.
        collector = (ROOT / 'collector.py').read_text(encoding='utf-8')
        retention = int(re.search(r'^RETENTION_DAYS = (\d+)$', collector, re.M).group(1))
        self.assertEqual(m.RECENT_DAYS, retention + 1)

    def test_the_live_smoke_test_checks_the_same_window(self):
        # live-smoke.yml checks the deployed page after a merge. tests/runtime-smoke.test.cjs
        # runs its inline Node script on index.html; no pull request check runs its bash greps
        # (tests/deploy-checks.test.cjs runs the UI deploy's own greps only).
        smoke = (ROOT / '.github' / 'workflows' / 'live-smoke.yml').read_text(encoding='utf-8')
        self.assertEqual(set(re.findall(r'const MAP_RECENT_EVENT_DAYS = (\d+);', smoke)), {str(m.RECENT_DAYS)})


if __name__ == '__main__':
    unittest.main()

