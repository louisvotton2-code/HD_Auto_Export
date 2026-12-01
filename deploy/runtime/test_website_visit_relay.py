"""Verify private event handling, bounded failure and hourly coverage."""

from http.client import HTTPConnection, HTTPException, RemoteDisconnected
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import count
import json
from pathlib import Path
from queue import Queue
import runpy
from select import select
from threading import Event, Thread
from time import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


RELAY = runpy.run_path(str(Path(__file__).resolve().parent/'production/website-visit-relay.py'))
HOUR = 1_795_233_600_000
PrivateApi = RELAY['PrivateApi']
DeliveryFailure = RELAY['DeliveryFailure']
DOCUMENT = {'version': 1, 'kind': 'document', 'observedAt': '2026-11-25T09:00:00.000Z',
            'address': '192.0.2.4'}


class PrivateApiTransport(unittest.TestCase):
    def send(self, connection):
        with patch.dict(PrivateApi.__call__.__globals__, HTTPConnection=Mock(return_value=connection)):
            return PrivateApi('127.0.0.1', 'fixture-key')(DOCUMENT)

    def test_retry_is_limited_to_connection_establishment(self):
        connection = Mock()
        connection.connect.side_effect = [TimeoutError, None]
        connection.getresponse.return_value = SimpleNamespace(status=204)
        self.assertEqual(self.send(connection), (True, False))
        self.assertEqual(connection.connect.call_count, 2)
        self.assertEqual(connection.request.call_count, 1)

        connection.reset_mock()
        connection.connect.side_effect = ConnectionRefusedError
        with self.assertRaisesRegex(DeliveryFailure, '^connectFailed$'):
            self.send(connection)
        self.assertEqual(connection.connect.call_count, 2)
        connection.request.assert_not_called()

    def test_possible_send_or_commit_is_never_replayed(self):
        for method, error in (('request', BrokenPipeError), ('getresponse', RemoteDisconnected)):
            with self.subTest(method=method):
                connection = Mock()
                getattr(connection, method).side_effect = error
                with self.assertRaisesRegex(DeliveryFailure, '^outcomeUncertain$'):
                    self.send(connection)
                connection.connect.assert_called_once()
                connection.request.assert_called_once()
                connection.close.assert_called_once()

    def test_http_rejections_are_classified_without_post_retries(self):
        for status, category in ((400, 'httpRejected'), (404, 'httpRejected'), (429, 'httpRateLimited'),
                                 (500, 'httpUnavailable'), (503, 'httpUnavailable'), (307, 'httpUnexpected')):
            with self.subTest(status=status):
                connection = Mock()
                connection.getresponse.return_value = SimpleNamespace(status=status)
                with self.assertRaisesRegex(DeliveryFailure, f'^{category}$'):
                    self.send(connection)
                connection.request.assert_called_once()
                connection.close.assert_called_once()

    def test_first_post_after_real_server_idle_close_is_delivered(self):
        documents = []
        closed_or_idle = Event()

        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def setup(self):
                super().setup()
                self.connection.settimeout(0.15)

            def do_POST(self):
                documents.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
                self.send_response_only(204)
                self.end_headers()

            def finish(self):
                super().finish()
                closed_or_idle.set()

            def log_error(self, *_):
                pass

        with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
            thread = Thread(target=server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True)
            thread.start()
            try:
                prior = HTTPConnection('127.0.0.1', server.server_port, timeout=1)
                try:
                    prior.request('POST', RELAY['PRIVATE_ENDPOINT'], json.dumps(DOCUMENT))
                    self.assertEqual(prior.getresponse().status, 204)
                    self.assertTrue(select([prior.sock], [], [], 2)[0])
                    with self.assertRaises((OSError, HTTPException)):
                        prior.request('POST', RELAY['PRIVATE_ENDPOINT'], json.dumps(DOCUMENT))
                        prior.getresponse()
                finally:
                    prior.close()
                documents.clear()
                closed_or_idle.clear()

                def local(host, _, *, timeout):
                    return HTTPConnection(host, server.server_port, timeout=timeout)

                with patch.dict(PrivateApi.__call__.__globals__, HTTPConnection=local):
                    relay = PrivateApi('127.0.0.1', 'fixture-key')
                    self.assertEqual(relay(DOCUMENT), (False, False))
                    self.assertTrue(closed_or_idle.wait(2))
                    self.assertEqual(relay(DOCUMENT), (False, False))
                self.assertEqual(documents, [DOCUMENT, DOCUMENT])
            finally:
                server.shutdown()
                thread.join(2)

    def test_exact_ad_receipt_checked_only_when_requested(self):
        connection = Mock()
        response = connection.getresponse.return_value
        response.status = 204
        relay = PrivateApi('127.0.0.1','fixture-key')
        with patch.dict(PrivateApi.__call__.__globals__, HTTPConnection=Mock(return_value=connection)):
            self.assertEqual(relay(DOCUMENT), (False, False))
            response.getheader.assert_not_called()
            for marker in (None, 'accepted, accepted', 'Accepted', 'accepted'):
                response.getheader.return_value = marker
                for code in ('S09', 'S9_video'):
                    self.assertEqual(relay(dict(DOCUMENT, adCode=code)), (False, marker=='accepted'))
                    response.getheader.assert_called_with(RELAY['AD_ACCEPTED_HEADER'])


class VisitRelay(unittest.TestCase):
    def test_gateway_envelope_uses_one_ephemeral_address(self):
        prefix = b'<190>Nov  8 20:15:00 hd_visit: v1 '
        instant = 1_795_260_310_123
        parse = RELAY['decode']
        self.assertEqual(parse(prefix+b'visit 1795260310.123 ::ffff:c000:204', instant),
                         {'kind': 'visit', 'atMs': instant, 'address': '192.0.2.4'})
        self.assertEqual(parse(prefix+b'coverage 1795260310.123', instant),
                         {'kind': 'coverage', 'atMs': instant})
        self.assertEqual(parse(prefix+b'visit 1795260310.123 192.0.2.4 ads S09', instant),
                         {'kind': 'visit', 'atMs': instant, 'address': '192.0.2.4', 'adEnabled': True, 'adCode': 'S09'})
        self.assertEqual(parse(prefix+b'visit 1795260310.123 192.0.2.4 ads', instant),
                         {'kind': 'visit', 'atMs': instant, 'address': '192.0.2.4', 'adEnabled': True})
        self.assertEqual(parse(prefix+b'coverage 1795260310.123 ads', instant),
                         {'kind': 'coverage', 'atMs': instant, 'adEnabled': True})
        for payload in (b'visit 1795260310.123 192.0.2.4 extra', b'visit 1795260310.123 ::1%en0',
                        b'coverage 1795260310.123 192.0.2.4', b'visit 1795260010.123 192.0.2.4',
                        b'visit 1795260310.123 192.0.2.4 ads s09', b'coverage 1795260310.123 ads S09',
                        b'visit 1795260310.123 192.0.2.4 ads S099', b'visit 1795260310.123 ads S09',
                        b'visit 1795260310.123 192.0.2.4 S09'):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                parse(prefix+payload, instant)

    def test_video_wire_values_are_canonical_and_fit_the_existing_limit(self):
        visit = b'<190>Nov  8 20:15:00 hd_visit: v1 visit 1795260310.123 ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'
        instant = 1_795_260_310_123
        for code in (b'S0_video', b'S9_video', b'S99_video', b'S09'):
            packet = visit+b' ads '+code
            self.assertLessEqual(len(packet), RELAY['DATAGRAM_LIMIT'])
            self.assertEqual(RELAY['decode'](packet, instant)['adCode'], code.decode())
        for suffix in (b' S9_video', b' ads S09_video', b' ads s9_video', b' ads S9_VIDEO',
                       b' ads S100_video', b' ads S9_video S09', b' ads S9_videobot'):
            with self.subTest(suffix=suffix), self.assertRaises(ValueError):
                RELAY['decode'](visit+suffix, instant)

    def test_hour_only_closes_after_delivery_and_coverage_window(self):
        coverage = RELAY['Coverage']()
        hour = HOUR-HOUR%3_600_000
        for stamp in range(hour-15_000, hour+3_631_000, 15_000):
            coverage.observe(stamp, heartbeat=True)
        coverage.sealed(hour-3_600_000)
        self.assertIsNone(coverage.ready(hour+3_600_000))
        self.assertIsNone(coverage.ready(hour+3_725_000))
        self.assertEqual(coverage.ready(hour+3_725_000, lambda _: 0), (hour, 'complete'))
        self.assertEqual(coverage.ready(hour+3_725_000, lambda _: 1), (hour, 'partial'))
        self.assertEqual(coverage.ready(hour+4_200_000), (hour, 'partial'))
        coverage.observe(hour+1000, lost=True)
        self.assertEqual(coverage.ready(hour+3_725_000, lambda _: 0), (hour, 'partial'))
        coverage.sealed(hour)
        self.assertIsNone(coverage.ready(hour+3_725_000))

    def test_ad_coverage_needs_an_uninterrupted_marked_hour(self):
        hour = HOUR-HOUR%3_600_000
        for mode, expected in (('enabled', 'complete'), ('mixed', 'partial'), ('disabled', None)):
            coverage = RELAY['Coverage']()
            for stamp in range(hour-15_000, hour+3_631_000, 15_000):
                coverage.observe(stamp, heartbeat=True,
                                 ad_enabled=mode == 'enabled' or (mode == 'mixed' and stamp != hour+15_000))
            coverage.sealed(hour-3_600_000)
            self.assertEqual(coverage.ready(hour+3_725_000, lambda _: 0), (hour, 'complete'))
            self.assertEqual(coverage.ad_status(hour, 'complete'), expected)
            self.assertEqual(coverage.ad_status(hour, 'partial'), 'partial' if expected else None)
            if mode == 'enabled':
                coverage.observe(hour+1000, ad_enabled=False)
                self.assertEqual(coverage.ad_status(hour, 'complete'), 'partial')

    def test_one_existing_document_delivery_optionally_contains_only_the_canonical_code(self):
        for code, enabled, video, acknowledged, sent in (
            ('S09', False, False, False, False), ('S09', True, False, False, True),
            ('S09', True, False, True, True), ('S9_video', True, False, False, False),
            ('S9_video', True, True, False, True), ('S9_video', True, True, True, True),
        ):
            inbox, stop = Queue(), Event()
            timestamp = int(time()*1000)
            inbox.put({'kind': 'visit', 'atMs': timestamp, 'address': '192.0.2.4', 'adCode': code})
            seen = []
            health, coverage = RELAY['Health'](), RELAY['Coverage']()

            def send(event):
                seen.append(event)
                stop.set()
                return False, acknowledged

            RELAY['deliver'](inbox, send, health, coverage, stop, ad_sources=enabled, ad_video_sources=video)
            self.assertEqual(seen, [dict(DOCUMENT, observedAt=RELAY['utc_iso'](timestamp),
                                         **({'adCode': code} if sent else {}))])
            self.assertEqual(health.counts.get('adDocumentUnconfirmed',0), int(enabled and not acknowledged))
            self.assertEqual(health.counts['forwarded'],1)
            self.assertEqual(bool(coverage.ad_gaps), enabled and not acknowledged)

    def test_unconfirmed_complete_ad_hour_retries_once_as_partial_without_changing_site_status(self):
        hour = HOUR-HOUR%3_600_000
        inbox, stop, health, coverage = Queue(), Event(), RELAY['Health'](), RELAY['Coverage']()
        for stamp in range(hour-15_000,hour+3_631_000,15_000):
            coverage.observe(stamp,heartbeat=True,ad_enabled=True)
        coverage.sealed(hour-3_600_000)
        sent = []
        def send(payload):
            sent.append(payload)
            if len(sent)==2:stop.set()
            return False, len(sent)==2
        ticks = count(step=16)
        with patch.dict(RELAY['deliver'].__globals__, time=lambda:(hour+3_725_000)/1000,
                        monotonic=lambda:next(ticks),audited_count=lambda *_:0):
            RELAY['deliver'](inbox,send,health,coverage,stop,ad_sources=True)
        self.assertEqual([(value['status'],value['adStatus']) for value in sent],
                         [('complete','complete'),('complete','partial')])
        self.assertEqual(health.counts,{'adCoverageUnconfirmed':1,'coverageComplete':1})

    def test_relay_does_not_deduplicate_or_retry_failed_documents(self):
        health, coverage = RELAY['Health'](), RELAY['Coverage']()
        inbox, stop = Queue(), Event()
        timestamp = int(time()*1000)
        for offset in (0, 1):
            inbox.put({'kind': 'visit', 'atMs': timestamp-offset, 'address': '192.0.2.4'})
        seen = []

        def send(event):
            seen.append(event)
            if len(seen) == 1:
                raise DeliveryFailure('outcomeUncertain')
            stop.set()
            return True, False

        RELAY['deliver'](inbox, send, health, coverage, stop)
        self.assertEqual([event['kind'] for event in seen], ['document', 'document'])
        self.assertLess(seen[0]['observedAt'], seen[1]['observedAt'])
        self.assertEqual(health.counts, {'connectRecovered': 1, 'deliveryFailed': 1,
                                        'outcomeUncertain': 1, 'forwarded': 1})
        self.assertEqual(coverage.ready(timestamp+3_725_000)[1], 'partial')


if __name__ == '__main__':
    unittest.main()
