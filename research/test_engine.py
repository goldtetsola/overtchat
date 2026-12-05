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
    async def research_query(self, conversation):
        prompts, planned = [], []

        class Client:
            def __init__(self, **_):
                self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

            async def create(self, **request):
                prompts.append(request['messages'][-1]['content'])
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
                'models': {role: {'model': role, 'baseUrl': 'http://proxy/v1'} for role in ['planner', 'researcher', 'verifier', 'writer']},
            }))
            import gpt_researcher
            with patch.dict(os.environ, {'COMMUNICATION_CONTRACT_PATH': str(folder / 'contract.md')}), \
                    patch.object(engine, 'AsyncOpenAI', Client), \
                    patch.object(gpt_researcher.GPTResearcher, '__init__', plan), \
                    self.assertRaises(Planned):
                await engine.run(folder / 'input.json')
        return prompts, planned

    async def test_follow_up_is_researched_as_the_question_the_conversation_defines(self):
        prompts, planned = await self.research_query('User: Which apps summarise non-fiction books?\n\nAssistant: Blinkist and Shortform.')
        self.assertIn('Which apps summarise non-fiction books?', prompts[0])
        self.assertIn('deeper research into what is available', prompts[0])
        self.assertEqual(planned, ['Which book-recap apps are available, and how do they compare?'])

    async def test_a_standalone_question_is_researched_unchanged(self):
        prompts, planned = await self.research_query('')
        self.assertEqual(prompts, [])
        self.assertEqual(planned, ['I think we need to do deeper research into what is available.'])


if __name__ == '__main__':
    unittest.main()
