"""Rebuild the legacy dispatch scorer with Python, NumPy and SciPy.

Input: one deduplicated synthetic utterance per line, 0 (work) or 1 (fact),
a tab, then lowercase words. Keep test utterances out of this corpus.
"""
import base64
import collections
import hashlib
import json
from pathlib import Path
import sys
import zlib

import numpy as np
from scipy import optimize, sparse, special


def features(text):
    result = {}
    for position, word in enumerate(text.split()):
        token = f"^{word}$"
        for length in range(2, 7):
            for start in range(len(token) - length + 1):
                key = token[start:start + length]
                weight = 1 if "^" in key or "$" in key else 0.7
                result[key] = max(result.get(key, 0), weight * (1 if position else 1.5))
    return result


corpus = Path(sys.argv[1]).read_bytes()
rows = [line.split("\t", 1) for line in corpus.decode().splitlines()]
x = [features(text) for _, text in rows]
counts = collections.Counter(key for row in x for key in row)
columns = {key: i for i, key in enumerate(k for k in counts if counts[k] >= 5)}
indices, keys, values = zip(*((i, columns[k], v) for i, row in enumerate(x)
                              for k, v in row.items() if k in columns))
matrix = sparse.csr_matrix((values, (indices, keys)), shape=(len(rows), len(columns)))
labels = np.array([2 * int(label) - 1 for label, _ in rows])


def loss(weights):
    margin = -labels * (matrix @ weights)
    cost = np.logaddexp(0, margin).sum() + 3 * (weights @ weights)
    gradient = matrix.T @ (-labels * special.expit(margin)) + 6 * weights
    return cost, gradient


fit = optimize.minimize(loss, np.zeros(len(columns)), method="L-BFGS-B", jac=True)
assert fit.success, fit.message
weights = {k: round(float(w), 3) for k, w in zip(columns, fit.x) if abs(w) > 0.01}
payload = json.dumps(weights, ensure_ascii=False, separators=(",", ":")).encode()
model = dict(samples=len(rows), sha256=hashlib.sha256(corpus).hexdigest(),
             data=base64.b64encode(zlib.compress(payload, 9)).decode())
target = Path(__file__).resolve().parents[1] / "lib" / "dispatchWeights.json"
target.write_text(json.dumps(model, indent=2) + "\n")
