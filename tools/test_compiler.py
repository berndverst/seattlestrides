import unittest

from compile import classification, has_corridor_name


class RoutingAccessTest(unittest.TestCase):
    def test_excludes_motorways_ramps_private_and_conditional_closures(self):
        examples = [
            {'highway': 'motorway', 'foot': 'yes'},
            {'highway': 'trunk_link', 'sidewalk': 'both'},
            {'highway': 'primary_link', 'foot': 'designated'},
            {'highway': 'primary', 'ref': 'WA 99', 'sidewalk': 'both'},
            {'highway': 'unclassified', 'motorroad': 'yes'},
            {'highway': 'primary', 'expressway': 'yes', 'foot': 'designated'},
            {'highway': 'path', 'access': 'private', 'foot': 'yes'},
            {'highway': 'path', 'temporary:access': 'no'},
            {'highway': 'path', 'foot:forward:conditional': 'no @ (22:00-06:00)'},
            {'highway': 'secondary', 'sidewalk': 'separate'},
            {'highway': 'residential', 'disused:highway': 'residential'},
        ]
        for tags in examples:
            with self.subTest(tags=tags):
                self.assertIsNone(classification(tags))

    def test_preserves_separate_public_foot_crossing_and_marks_unknown_deck(self):
        self.assertEqual(classification({
            'highway': 'cycleway', 'foot': 'designated', 'surface': 'asphalt', 'bridge': 'yes',
            'oneway': 'yes', 'oneway:foot': '-1',
        }), (1, 1, True, 2))
        self.assertEqual(classification({
            'highway': 'footway', 'footway': 'crossing', 'surface': 'concrete',
        }), (2, 1, False, 3))
        self.assertEqual(classification({'highway': 'cycleway', 'foot': 'designated', 'ref': 'I-90'}), (1, 0, False, 3))

    def test_verified_corridor_name_handles_mapped_variants(self):
        self.assertTrue(has_corridor_name({'name': 'I 90 Trail'}))
        self.assertTrue(has_corridor_name({'official_name': 'Burke–Gilman Trail'}))
        self.assertFalse(has_corridor_name({'name': 'Interstate 90 Expressway'}))


if __name__ == '__main__':
    unittest.main()
