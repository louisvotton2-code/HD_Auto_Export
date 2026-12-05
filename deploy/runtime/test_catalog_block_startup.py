from dataclasses import replace
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent/'production'))
from catalog_block_startup import SealedCatalog, StartupRefused, start_after_verification, start_catalog_candidate, wait_ready

from catalog_block_prepare import prepare_catalog_slot
from catalog_operation_fence import FenceUnavailable

LIMIT = 640*1024**2
SEALED = SealedCatalog('a'*40, 'b', 'c', {'en':1024}, {'en':430279}, {'en':{'boundOverview':1024,'boundUsd':1024}},
                       'd'*64, ('/private/catalog-blocks',))
RESULT = dict(complete=True, release=SEALED.reader_release, epoch=SEALED.epoch, fxVersion=SEALED.fx_version,
              catalogDigest=SEALED.artifact_digest, verifiedBuckets=SEALED.buckets, sourceRows=SEALED.rows,
              byLanguage=SEALED.physical, readOnlyMounts=list(SEALED.read_only_mounts))
OBSERVED = dict(ready=True, release=SEALED.reader_release, memory=dict(peak=540348416,limit=LIMIT,oom=0,oomKill=0),
                readBlocks=dict(loaded=SEALED.buckets, saturated=[], control={'active':True},
                                installedFxByLocale=SEALED.buckets, installedFxVersionByLocale={'en':SEALED.fx_version},
                                overviewCoverage={'en':{'ready':1024,'required':1024}}))


class StartupTests(unittest.TestCase):
    def test_dispatch_and_readiness_are_serial(self):
        events=[]
        mocks=Mock()
        mocks.guard.side_effect=lambda: events.append('guard') or ('same',)
        mocks.verify.side_effect=lambda **_: events.append('verify') or RESULT
        mocks.record.side_effect=lambda *_: events.append('record')
        mocks.launch.side_effect=lambda: events.append('launch') or 'new'
        mocks.metrics.side_effect=lambda target: events.append('ready') or OBSERVED
        mocks.after.side_effect=lambda target: events.append('post') or True
        result=start_catalog_candidate(SEALED,artifact={},guarded_identity=mocks.guard,verified_receipt=mocks.record,
                                       launch=mocks.launch,read_metrics=mocks.metrics,api_limit=LIMIT,
                                       post_start=mocks.after,verify=mocks.verify)
        self.assertEqual((result,events),(('new',OBSERVED),['guard','verify','guard','record','launch','ready','post']))

    def test_wrong_epoch_or_mount_never_starts_candidate(self):
        for invalid in ({'epoch':'other'},{'readOnlyMounts':['/data']},{'byLanguage':{}}):
            start=Mock()
            with self.assertRaisesRegex(StartupRefused,'sealed generation'):
                start_after_verification(SEALED,guarded_identity=lambda:'same',verify=lambda:{**RESULT,**invalid},
                                         record=Mock(),start=start)
            start.assert_not_called()

    def test_identity_change_blocks_launch(self):
        start=Mock()
        with self.assertRaisesRegex(StartupRefused,'identity'):
            start_after_verification(SEALED,guarded_identity=Mock(side_effect=['pre','post']),verify=lambda:RESULT,
                                     record=Mock(),start=start)
        start.assert_not_called()

    def test_expired_evidence_never_starts(self):
        for limits in ((0,121,121),(0,2,18)):
            start=Mock()
            with self.assertRaises(StartupRefused):
                start_after_verification(SEALED,guarded_identity=lambda:'same',verify=lambda:RESULT,
                                         record=Mock(),start=start,clock=Mock(side_effect=limits))
            start.assert_not_called()

    def test_incomplete_fx_and_overview_are_not_ready(self):
        blocks=OBSERVED['readBlocks']
        for wrong in ({'installedFxByLocale':{'en':1023}}, {'installedFxVersionByLocale':{'en':'wrong'}},
                      {'overviewCoverage':{'en':{'ready':1023,'required':1024}}}, {'saturated':['en']}):
            sample={**OBSERVED,'readBlocks':{**blocks,**wrong}}
            with self.assertRaisesRegex(StartupRefused,'has not loaded'):
                wait_ready(SEALED,read_metrics=lambda:sample,api_limit=LIMIT,clock=Mock(side_effect=[0,1,156]),nap=Mock())

    def test_empty_and_unquoted_buckets_follow_sealed_attachment_counts(self):
        prior=OBSERVED['readBlocks']
        for fx, count in (('current',1023),(None,0)):
            sealed=replace(SEALED,fx_version=fx,physical={'en':{'boundOverview':1023,'boundUsd':count}})
            sample={**OBSERVED,'readBlocks':{**prior,'installedFxByLocale':{'en':count},
                'installedFxVersionByLocale':{'en':fx},'overviewCoverage':{'en':{'ready':1023,'required':1023}}}}
            self.assertEqual(wait_ready(sealed,read_metrics=lambda:sample,api_limit=LIMIT),sample)


    def test_formal_quote_binding_rejects_a_synthetic_only_database_result(self):
        app_dir=str(Path(__file__).resolve().parent)
        quote={'version':'current','rateCnyPerUsd':'7'}
        plan=dict(database='db',release='release',mountSource=app_dir,apiLimitBytes=LIMIT,
                  epoch='epoch',quote=quote,verifiedBuckets={'zh':1024,'en':1024,'ru':1024},
                  sourceRows={},byLanguage={},catalogDigest='digest',apiImage='image')
        spec=dict(mem_limit=LIMIT,user='1000:1000',environment={'PUBLIC_CATALOG_BLOCK_ROOT':'/private/catalog-blocks',
                  'HD_DATABASE_NAME':'db','HD_RELEASE_ID':'release'},volumes=[{'type':'bind','source':app_dir,
                  'target':'/private/catalog-blocks','read_only':True,'bind':{'create_host_path':False}}])
        database=Mock(return_value='{"database":"db","epoch":"epoch","tracking":true,"quote":null}')
        launch=Mock()
        run=lambda _sealed, **callbacks: callbacks['guarded_identity']()
        with patch('catalog_block_prepare.before_release_mutation'), \
             patch('catalog_block_prepare.start_catalog_candidate',side_effect=run), \
             self.assertRaisesRegex(StartupRefused,'FX quote changed'):
            prepare_catalog_slot(plan,spec,database_container='pg',read_command=database,
                incumbent_guard=lambda _:('same',),record=Mock(),launch=launch,
                candidate_attestation=Mock(),private_health=Mock())
        self.assertIn("f.source='exchange_rate_api'", database.call_args.args[-1])
        launch.assert_not_called()

    def test_inflight_maintenance_leaves_the_incumbent_untouched(self):
        callback = Mock()
        with patch('catalog_block_prepare.before_release_mutation',side_effect=FenceUnavailable('in-flight')), \
             self.assertRaises(FenceUnavailable):
            prepare_catalog_slot({}, {}, database_container='pg', read_command=callback,
                incumbent_guard=callback, record=callback, launch=callback,
                candidate_attestation=callback, private_health=callback)
        callback.assert_not_called()

    def test_no_limit_increase_and_no_oom(self):
        for wrong in ({'limit':LIMIT+1}, {'oom':1},{'peak':LIMIT}):
            sample={**OBSERVED,'memory':{**OBSERVED['memory'],**wrong}}
            with self.assertRaisesRegex(StartupRefused,'memory pressure'):
                wait_ready(SEALED,read_metrics=lambda:sample,api_limit=LIMIT)
