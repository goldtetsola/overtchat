"""Research question framing; models and GPT Researcher are replaced at their boundaries."""
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import engine


class Planned(Exception):
    pass


class FramingTests(unittest.IsolatedAsyncioTestCase):
    async def research_query(self, conversation, models=None):
        requests, planned = [], []

        class Client:
            def __init__(self, **_):
                self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

            async def create(self, **request):
                requests.append(request)
                message = SimpleNamespace(content='Which book-recap apps are available, and how do they compare?')
                return SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=message)], usage=None)

        def plan(_researcher, query, **_):
            planned.append(query)
            raise Planned

        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            (folder / 'contract.md').write_text('Contract')
            (folder / 'input.json').write_text(json.dumps({
                'query': 'I think we need to do deeper research into what is available.', 'conversation': conversation,
                'models': models or {role: {'model': role, 'baseUrl': 'http://proxy/v1'} for role in ['planner', 'researcher', 'verifier', 'writer']},
            }))
            import gpt_researcher
            with patch.dict(os.environ, {'COMMUNICATION_CONTRACT_PATH': str(folder / 'contract.md')}), \
                    patch.object(engine, 'AsyncOpenAI', Client), \
                    patch.object(gpt_researcher.GPTResearcher, '__init__', plan), \
                    self.assertRaises(Planned):
                await engine.run(folder / 'input.json')
        return requests, planned

    async def test_follow_up_is_researched_as_the_question_the_conversation_defines(self):
        requests, planned = await self.research_query('User: Which apps summarise non-fiction books?\n\nAssistant: Blinkist and Shortform.')
        prompt = requests[0]['messages'][-1]['content']
        self.assertIn('Which apps summarise non-fiction books?', prompt)
        self.assertIn('deeper research into what is available', prompt)
        self.assertEqual(planned, ['Which book-recap apps are available, and how do they compare?'])

    async def test_a_standalone_question_is_researched_unchanged(self):
        requests, planned = await self.research_query('')
        self.assertEqual(requests, [])
        self.assertEqual(planned, ['I think we need to do deeper research into what is available.'])

    async def test_shared_planner_and_writer_model_routes_by_role(self):
        shared_models = {
            'planner': {'model': 'gemini-neon', 'baseUrl': 'http://proxy/v1'},
            'researcher': {'model': 'gemini-hydrogen', 'baseUrl': 'http://proxy/v1'},
            'verifier': {'model': 'gemini-carbon', 'baseUrl': 'http://proxy/v1'},
            'writer': {'model': 'gemini-neon', 'baseUrl': 'http://proxy/v1'},
        }
        requests, planned = await self.research_query(
            'User: Compare local proxies.\n\nAssistant: Here are two.',
            models=shared_models,
        )
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0]['model'], 'gemini-neon')
        self.assertEqual(requests[0]['reasoning_effort'], 'medium')
        self.assertEqual(requests[0]['max_tokens'], 32768)
        self.assertEqual(requests[0]['messages'][0]['role'], 'system')
        self.assertEqual(planned, ['Which book-recap apps are available, and how do they compare?'])

    async def test_length_exhaustion_retries_once_with_low_effort(self):
        requests = []

        class Client:
            def __init__(self, **_):
                self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

            async def create(self, **request):
                requests.append(request)
                if len(requests) == 1:
                    return SimpleNamespace(
                        choices=[SimpleNamespace(finish_reason='length', message=SimpleNamespace(content=''))],
                        usage=None,
                    )
                return SimpleNamespace(
                    choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content='Which book-recap apps compare best?'))],
                    usage=None,
                )

        def plan(_researcher, query, **_):
            raise Planned(query)

        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            (folder / 'contract.md').write_text('Contract')
            (folder / 'input.json').write_text(json.dumps({
                'query': 'I think we need to do deeper research into what is available.',
                'conversation': 'User: Which apps summarise non-fiction books?',
                'models': {role: {'model': role, 'baseUrl': 'http://proxy/v1'} for role in ['planner', 'researcher', 'verifier', 'writer']},
            }))
            import gpt_researcher
            with patch.dict(os.environ, {'COMMUNICATION_CONTRACT_PATH': str(folder / 'contract.md')}), \
                    patch.object(engine, 'AsyncOpenAI', Client), \
                    patch.object(gpt_researcher.GPTResearcher, '__init__', plan), \
                    self.assertRaises(Planned) as ctx:
                await engine.run(folder / 'input.json')
        self.assertEqual(len(requests), 2)
        self.assertEqual(requests[0]['reasoning_effort'], 'medium')
        self.assertEqual(requests[1]['reasoning_effort'], 'low')
        self.assertEqual(ctx.exception.args[0], 'Which book-recap apps compare best?')


if __name__ == '__main__':
    unittest.main()
