"""Offline MLX CPU fallback for hosts where the Metal compiler cannot start."""
import os
os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1',
                  TOKENIZERS_PARALLELISM='false')
from pathlib import Path
import json
import sys
import mlx.core as mx
mx.set_default_device(mx.cpu)
from mlx_lm import load, stream_generate

MODEL = Path(__file__).resolve().parents[1] / 'weights/chat-qwen35-4b'


class Engine:
    def __init__(self):
        mx.set_cache_limit(512 * 1024**2)
        self.model, self.tok = load(str(MODEL), trust_remote_code=False)
        self.end = self.tok.convert_tokens_to_ids('</think>')
        if mx.default_device() != mx.cpu:
            raise RuntimeError('Expected a CPU runner')

    def answer(self, request, emit, kv_bits=None):
        thinking = request['reasoning_effort'] != 'none'
        prompt = self.tok.apply_chat_template(request['messages'], add_generation_prompt=True,
                                              tokenize=True, enable_thinking=thinking)
        if len(prompt) > 8192:
            raise ValueError('Shorten the CPU conversation')
        for a in stream_generate(self.model, self.tok, prompt, max_tokens=request['max_tokens'],
                                 kv_bits=kv_bits, kv_group_size=64, quantized_kv_start=0,
                                 prefill_step_size=256):
            if thinking:
                if a.token == self.end:
                    thinking = False
            elif a.text:
                emit(a.text)
        return dict(finish=a.finish_reason, usage=dict(prompt_tokens=a.prompt_tokens,
                    completion_tokens=a.generation_tokens), prefill=a.prompt_tps, decode=a.generation_tps,
                    peak=a.peak_memory)


def send(row):
    print(json.dumps(row), flush=True)


if __name__ == '__main__':
    engine = Engine()
    for line in sys.stdin:
        try:
            send(engine.answer(json.loads(line), lambda s: send(dict(delta=s))))
        except Exception as exc:
            print(type(exc).__name__, file=sys.stderr)
            send(dict(error='Local CPU generation failed. Start a shorter conversation.'))
