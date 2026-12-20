"""Offline DeepSeek contract checks: exercise the real service, never the provider."""
from io import BytesIO
import json
from threading import Event
import unittest
from unittest.mock import patch

from src.desktop.ai import AiService, structured_answer


SUBJECT = (4703, 123456789.25)
PROCESS = {'platform': 'Linux', 'process': {'pid': 4703, 'name': 'Renderer'},
           'sample_count': 90, 'window_seconds': 89, 'metrics': {'rss': 378 * 1024**2},
           'can_suggest_low_priority': True}
FILE = {'platform': 'Linux', 'kind': 'file', 'risk': 'low', 'read_only': False,
        'scan_complete': True, 'name': 'model.gguf', 'examples': [{'path': '~/models/model.gguf'}]}
LIMIT = {'action': 'set_limit', 'priority': 'primary', 'reason': '减轻持续增长带来的压力。',
         'limits': {'memory_high': 512 * 1024**2}}
PRIORITY = {'action': 'low_priority', 'priority': 'secondary', 'reason': '压力较高时允许护栏介入。'}
REPORT = {'status': 'risk', 'summary': '发现持续增长。', 'behavior': '可能用于页面渲染。',
          'findings': ['内存多次上升。', 'CPU 较稳定。'],
          'prediction': {'trend': 'rising', 'confidence': 'medium', 'description': '负载延续时可能上升。'},
          'recommendations': [LIMIT, PRIORITY]}


class Response(BytesIO):
    status = 200

    def __init__(self, content, finish='stop'):
        if not isinstance(content, str):
            content = json.dumps(content, ensure_ascii=False)
        super().__init__(json.dumps({'choices': [{'message': {'content': content},
                                                  'finish_reason': finish}]}).encode())
        self.done = Event()

    def close(self):
        super().close()
        self.done.set()


class DiagnosisTests(unittest.TestCase):
    def setUp(self):
        self.service = AiService()
        self.addCleanup(self.service.shutdown)

    def ask(self, content, summary=PROCESS, mode='process', subject=SUBJECT, finish='stop'):
        response = Response(content, finish)
        with patch('src.desktop.ai.urllib.request.build_opener') as opener:
            opener.return_value.open.return_value = response
            started = self.service.ask(summary, mode, 'fixture', 'deepseek-flash', '本机目标', subject)
            self.assertTrue(response.done.wait(3))
            sent = json.loads(opener.return_value.open.call_args.args[0].data)
        self.assertEqual(self.service.request_data(started['request']), sent)
        self.assertEqual(json.loads(sent['messages'][-1]['content']), summary)
        self.assertNotIn('fixture', str(sent))
        self.assertNotIn(str(SUBJECT[1]), str(sent))
        self.sent = sent
        result = self.service.state()
        self.assertFalse(result['busy'])
        self.assertEqual(result['request'], started['request'])
        return result

    def test_process_modes_return_diagnosis_and_only_local_drafts(self):
        for mode in ('process', 'analyze', 'predict'):
            with self.subTest(mode=mode):
                result = self.ask('```json\n' + json.dumps(REPORT) + '\n```', mode=mode)
                self.assertEqual(self.sent.get('response_format'), {'type': 'json_object'})
                self.assertEqual(self.sent['max_tokens'], 1000)
                prompt = self.sent['messages'][0]['content']
                for field in ('当前 RSS', '整机 CPU', '读取和写入速率', '未来 5 分钟'):
                    self.assertIn(field, prompt)
                self.assertEqual(result.get('diagnosis'), {
                    **REPORT, 'recommendations': [{k: v for k, v in LIMIT.items() if k != 'limits'}, PRIORITY]})
                self.assertEqual(result['actions'], [
                    {'kind': 'limit', 'key': list(SUBJECT), 'limits': {'memory_high': 536870912}},
                    {'kind': 'low_priority', 'key': list(SUBJECT)}])
                self.assertIn('发现持续增长', result['text'])
                self.assertNotIn('memory_high', result['text'])

    def test_stable_and_short_samples_prefer_observation_and_lower_confidence(self):
        result = self.ask({**REPORT, 'status': 'stable'}, {**PROCESS, 'window_seconds': 42})
        self.assertIn('diagnosis', result)
        diagnosis = result['diagnosis']
        self.assertEqual(diagnosis['prediction']['confidence'], 'low')
        self.assertIn('短', diagnosis['prediction']['description'])
        self.assertEqual([item['action'] for item in diagnosis['recommendations']
                          if item['priority'] == 'primary'], ['observe'])

    def test_no_long_term_claims_or_control_from_an_instant_or_empty_sample(self):
        for change in ({'sample_count': 2}, {'window_seconds': .5}, {'sample_count': None},
                       {'metrics': {'rss': None}}, {'window_seconds': None}):
            with self.subTest(change=change):
                result = self.ask(REPORT, {**PROCESS, **change})
                self.assertIn('diagnosis', result)
                diagnosis = result['diagnosis']
                self.assertEqual(diagnosis['status'], 'insufficient')
                self.assertEqual(diagnosis['prediction']['trend'], 'unknown')
                self.assertNotIn('发现持续增长', result['text'])
                self.assertEqual([r['action'] for r in diagnosis['recommendations']], ['observe'])
                self.assertEqual(result['actions'], [])

    def test_editable_limit_without_parameters_and_bounded_persistent_rule(self):
        result = self.ask({**REPORT, 'recommendations': [
            {'action': 'set_limit', 'priority': 'primary', 'reason': '请人工复核。'},
            {**LIMIT, 'priority': 'secondary', 'action': 'save_rule'}]})
        self.assertEqual(result['actions'], [
            {'kind': 'limit', 'key': list(SUBJECT), 'limits': {}},
            {'kind': 'save_rule', 'key': list(SUBJECT), 'limits': {'memory_high': 536870912}}])

    def test_untrusted_recommendations_cannot_select_targets_or_set_dangerous_limits(self):
        for bad in ({'pid': 1}, {'path': '/tmp/another'}, {'command': 'unused'}, {'action': 'delete'},
                    {'limits': {'memory_max': 500000000}}, {'limits': {'device': '8:0'}},
                    {'limits': {'memory_high': 1024}}, {'limits': {'memory_high': 64 * 1024**2}},
                    {'limits': {'memory_high': True}}, {'limits': {'memory_high': 2**53}},
                    {'limits': {'memory_high': '536870912'}}, {'limits': {'memory_high': 536870912.5}},
                    {'action': []}, {'reason': {}}, {'priority': 'execute'}):
            with self.subTest(bad=bad):
                result = self.ask({**REPORT, 'recommendations': [{**LIMIT, **bad}]})
                self.assertEqual(result['actions'], [])
                self.assertIn('diagnosis', result)
                self.assertNotIn('set_limit', str(result['diagnosis']))
        result = self.ask(REPORT, {**PROCESS, 'can_suggest_low_priority': False})
        self.assertEqual([a['kind'] for a in result['actions']], ['limit'])
        result = self.ask(REPORT, {**PROCESS, 'pressure_guard': {'allowlisted': True}})
        self.assertEqual([a['kind'] for a in result['actions']], ['limit'])
        for subject in (None, (4704, 12)):
            self.assertEqual(self.ask(REPORT, subject=subject)['actions'], [])
        small = {**PROCESS, 'metrics': {'rss': 1024**2}}
        for mib, count in ((15, 0), (16, 1)):
            item = {**LIMIT, 'limits': {'memory_high': mib * 1024**2}}
            self.assertEqual(len(self.ask({**REPORT, 'recommendations': [item]}, small)['actions']), count)

    def test_file_suggestions_have_no_target_and_respect_local_protection(self):
        reveal = {'action': 'reveal', 'priority': 'primary', 'reason': '核对用途。'}
        exclude = {'action': 'exclude', 'priority': 'secondary', 'reason': '无需再次扫描。'}
        report = {'status': 'observe', 'label': 'AI 模型资产', 'summary': '保留模型。',
                  'behavior': '可能用于推理。', 'findings': ['删除可能影响加载。'],
                  'recommendations': [reveal, exclude, {**reveal, 'path': '/tmp/another'}, LIMIT]}
        for flags in ({}, {'risk': 'high'}, {'read_only': True}, {'scan_complete': False}):
            with self.subTest(flags=flags):
                result = self.ask(report, {**FILE, **flags}, 'cleanup', None)
                self.assertIn('diagnosis', result)
                diagnosis = result['diagnosis']
                self.assertEqual(diagnosis['label'], 'AI 模型资产')
                self.assertNotIn('prediction', diagnosis)
                self.assertEqual([a['action'] for a in diagnosis['recommendations']],
                                 ['reveal'] if flags else ['reveal', 'exclude'])
                if flags.get('risk') == 'high':
                    self.assertEqual(diagnosis['status'], 'high_risk')
                self.assertEqual(result['actions'], [])
                self.assertNotIn('/tmp/another', str(result))
        group = self.ask(report, {**FILE, 'kind': 'group'}, 'cleanup', None)
        self.assertEqual(group['diagnosis']['recommendations'], [])

    def test_invalid_or_legacy_replies_remain_inert_and_do_not_reuse_old_state(self):
        self.ask(REPORT)
        for reply in ('普通诊断文本', {'text': '旧回答', 'actions': [{'kind': 'cleanup', 'path': '/tmp'}]},
                      {**REPORT, 'status': []}, {**REPORT, 'summary': None}, {**REPORT, 'findings': {}},
                      {**REPORT, 'prediction': {'trend': 'future'}}, {**REPORT, 'behavior': 'x' * 2048},
                      {**REPORT, 'recommendations': {}}, '{"summary":"回答没写完",', '[' * 1500):
            with self.subTest(reply=str(reply)[:40]):
                result = self.ask(reply)
                self.assertNotIn('diagnosis', result)
                self.assertTrue(result['text'])
                self.assertEqual(result['actions'], [])
                self.assertNotIn('/tmp', result['text'])
        self.assertTrue(self.ask('  ')['error'])

    def test_fallback_preserves_prose_not_truncated_or_legacy_controls(self):
        self.assertEqual(self.ask('[结果] **请继续观察**')['text'], '[结果] 请继续观察')
        for truncated in (REPORT, '{"status":"risk","summary":"发现持续增长。","findings":[',
                          '```json\n{"summary":"发现持续增长。","actions":[{"path":"/tmp/another"}'):
            result = self.ask(truncated, finish='length')
            self.assertIn('长度上限', result['text'])
            self.assertIn('发现持续增长。', result['text'])
            self.assertNotIn('/tmp/another', result['text'])
            self.assertNotIn('diagnosis', result)
            self.assertEqual(result['actions'], [])
        legacy = json.dumps({'text': '旧回答', 'actions': [
            {'kind': 'limit', 'pid': 4703, 'limits': {'memory_max': 536870912}},
            {'kind': 'cleanup', 'path': '/tmp/another'}]})
        self.assertEqual(structured_answer(legacy, SUBJECT, allow_cleanup=True), ('旧回答', []))
        for malformed in ('{"status":"stable",' + json.dumps(REPORT)[1:],
                          '{"unexpected":NaN,' + json.dumps(REPORT)[1:], '\u202e'):
            result = self.ask(malformed)
            self.assertNotIn('diagnosis', result)
            self.assertTrue(result['text'])
            self.assertEqual(result['actions'], [])

    def test_interrupted_generation_cannot_publish_drafts(self):
        for finish in ('content_filter', 'aborted', 'tool_calls', 'insufficient_system_resource'):
            with self.subTest(finish=finish):
                result = self.ask(REPORT, finish=finish)
                self.assertTrue(result['error'])
                self.assertNotIn('diagnosis', result)
                self.assertEqual(result['actions'], [])

    def test_cancel_only_affects_the_matching_generation(self):
        old = self.ask(REPORT)
        response = Response(REPORT)
        entered, resumed = Event(), Event()

        def delay(*args, **kwargs):
            entered.set()
            resumed.wait(3)
            return response

        with patch('src.desktop.ai.urllib.request.build_opener') as opener:
            opener.return_value.open.side_effect = delay
            try:
                new = self.service.ask(PROCESS, 'process', 'fixture', 'deepseek-flash', '新目标', SUBJECT)
                self.assertTrue(entered.wait(3))
                self.assertTrue(self.service.cancel(request=old['request'])['busy'])
                self.assertTrue(self.service.state()['busy'])
                cancelled = self.service.cancel(request=new['request'])
                self.assertFalse(cancelled['busy'])
                self.assertIn('取消', cancelled['error'])
            finally:
                resumed.set()
            self.assertTrue(response.done.wait(3))
        self.assertEqual(self.service.state(), cancelled)
        with self.assertRaises(ValueError):
            self.service.request_data(old['request'])


if __name__ == '__main__':
    unittest.main()
