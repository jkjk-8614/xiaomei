"""Translate canvas diagnostics with an on-demand English-to-Chinese CPU model."""

import hashlib
import json
import os
import tempfile
import textwrap
import threading
import time
from pathlib import Path

import requests


_TOKENIZER = 'https://huggingface.co/Helsinki-NLP/opus-mt-en-zh/resolve/408d9bc410a388e1d9aef112a2daba955b945255'
_ONNX = 'https://huggingface.co/Xenova/opus-mt-en-zh/resolve/046f55aec303cdee3e0318604406d4df20f1e8ea/onnx'
_ASSETS = {
    'source.spm': (_TOKENIZER, 806435, '5775ddc9e3ff2fae91554da56468ad35ff56edaba870fea74447bc7234bfdaa8'),
    'target.spm': (_TOKENIZER, 804600, '81dc94efa84e4025ef38d25d5d07429fe41e3eb29d44003f1db6fe98487b0052'),
    'vocab.json': (_TOKENIZER, 1617791, 'f1832ca38f7aa158b9a944ff583e4901e6b37d9d4ad9241f03838e636e9cfb03'),
    'encoder_model_quantized.onnx': (_ONNX, 52899742, 'd3b7912bf6a9bd27e4c074c2df91d4ff3d5b4bc5f7f6c8d7cc9c805c98fbafee'),
    'decoder_model_quantized.onnx': (_ONNX, 59842102, '2c66a3981099b40edbb3a0d65e015d05964d42fecb9780f8422776eff5939112'),
}
_model_lock = threading.Lock()
_model = None
_retry_after = 0.0


def _download_asset(directory, name, origin, size, checksum):
    destination = directory / name
    if destination.is_file() and destination.stat().st_size == size:
        with destination.open('rb') as existing:
            digest = hashlib.sha256()
            for chunk in iter(lambda: existing.read(1024 * 1024), b''):
                digest.update(chunk)
        if digest.hexdigest() == checksum:
            return
    digest = hashlib.sha256()
    count = 0
    with tempfile.NamedTemporaryFile(dir=directory, prefix=name + '.', suffix='.part', delete=False) as partial:
        temporary = Path(partial.name)
        try:
            with requests.get(f'{origin}/{name}?download=true', stream=True, timeout=(10, 35)) as response:
                response.raise_for_status()
                for chunk in response.iter_content(chunk_size=1024 * 1024):
                    count += len(chunk)
                    if count > size:
                        raise ValueError(f'Unexpected size for {name}')
                    digest.update(chunk)
                    partial.write(chunk)
            if count != size or digest.hexdigest() != checksum:
                raise ValueError(f'Invalid checksum or size for {name}')
            partial.close()
            os.replace(temporary, destination)
        finally:
            partial.close()
            temporary.unlink(missing_ok=True)


class _EnglishChinese:
    def __init__(self, directory):
        import numpy as np
        import onnxruntime as ort
        from sentencepiece import SentencePieceProcessor

        directory.mkdir(parents=True, exist_ok=True)
        for name, asset in _ASSETS.items():
            _download_asset(directory, name, *asset)
        self.source = SentencePieceProcessor(model_proto=(directory / 'source.spm').read_bytes())
        self.target = SentencePieceProcessor(model_proto=(directory / 'target.spm').read_bytes())
        self.vocab = json.loads((directory / 'vocab.json').read_text(encoding='utf-8'))
        self.pieces = {index: piece for piece, index in self.vocab.items()}
        self.language = self.vocab['>>cmn_Hans<<']
        self.unknown = self.vocab['<unk>']
        self.end = self.vocab['</s>']
        self.pad = self.vocab['<pad>']
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        self.encoder = ort.InferenceSession(str(directory / 'encoder_model_quantized.onnx'), options, providers=['CPUExecutionProvider'])
        self.decoder = ort.InferenceSession(str(directory / 'decoder_model_quantized.onnx'), options, providers=['CPUExecutionProvider'])
        self.np = np

    def _translate_chunk(self, text):
        ids = [self.vocab.get(piece, self.unknown) for piece in self.source.encode(text, out_type=str)]
        input_ids = self.np.array([[self.language, *ids, self.end]], dtype=self.np.int64)
        attention = self.np.ones_like(input_ids)
        hidden, = self.encoder.run(['last_hidden_state'], {'input_ids': input_ids, 'attention_mask': attention})
        tokens = [self.pad]
        for _ in range(min(256, 2 * len(ids) + 24)):
            logits, = self.decoder.run(['logits'], {
                'input_ids': self.np.array([tokens], dtype=self.np.int64),
                'encoder_attention_mask': attention,
                'encoder_hidden_states': hidden,
            })
            scores = logits[0, -1]
            scores[self.pad] = -self.np.inf
            token = int(scores.argmax())
            if token == self.end:
                break
            tokens.append(token)
        return self.target.decode([self.pieces[token] for token in tokens[1:]]).strip()

    def translate(self, text):
        # Keep long diagnostics within the model's context on both sides.
        lines = []
        for line in text.splitlines():
            chunks = textwrap.wrap(line, width=360)
            lines.append(''.join(self._translate_chunk(chunk) for chunk in chunks))
        return '\n'.join(lines).strip()


def translate(text, directory):
    global _model, _retry_after
    with _model_lock:
        if _model is None:
            if time.monotonic() < _retry_after:
                raise RuntimeError('Translation model temporarily unavailable')
            try:
                _model = _EnglishChinese(directory)
            except Exception:
                _retry_after = time.monotonic() + 30
                raise
        return _model.translate(text)
