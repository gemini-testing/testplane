# Rebuild `default@1`

Run from the Testplane repository root with the npm development dependencies installed.
The reference environment uses Python 3.13.7 and Node 24.13.0 on macOS arm64.
Download the complete `default-1-v21-dataset` directory and set `data` to its location.

```sh
training=src/ml-diff/models/default@1/training
data=tmp/default-1-v21-dataset
(cd "$data" && shasum -a 256 -c SHA256SUMS)

python3.13 -m venv tmp/ml-training-env
tmp/ml-training-env/bin/python -m pip install -r "$training/requirements.txt"
tmp/ml-training-env/bin/python "$training/train.py" "$data" tmp/rebuilt.br
```

The trainer fits all seven forests from the v21 matrices and refuses to overwrite an existing file.
If `model.br` is missing, verify the result against the checksum in [weights.ts](../weights.ts)
before restoring it.

```sh
echo '85762fe78d87d705bdda537d843989245d60522355a03f9950bc4f03aa8d80fa  tmp/rebuilt.br' | shasum -a 256 -c - &&
    cp -n tmp/rebuilt.br "$training/../model.br"
```

If the checksum differs, check the dataset and toolchain versions. A changed model needs a new version.

## Training data

Each `.npz` holds the original feature matrix `X`, binary targets `y` (0 for noise, 1 for a change to flag)
and sample weights `w`. Keep the row and column order intact.

| Forest | Training unit | Rows | Features |
| --- | --- | ---: | ---: |
| local | Selected 16×16 regions | 169,141 | 114 |
| patch | 16×16 regions labeled using control screenshots | 274,657 | 114 |
| window | 8×8 regions with surrounding context | 324,010 | 196 |
| ink | 5×5 neighborhoods around strokes | 820,324 | 144 |
| component | Connected groups of changed pixels | 267,602 | 54 |
| region | Candidates from multiple change maps, rows and columns | 439,410 | 205 |
| pair | Whole screenshot pairs, first 925 trees | 94,071 | 1,024 |
| continuation | Whole screenshot pairs, final 199 trees | 19,136 | 1,024 |

`pairs.jsonl.gz` and `continuation.jsonl.gz` index the two pair matrices by row.
All rows are training data, including examples from groups historically called
`blind` or `holdout`. The two stages may reuse examples.

## How the pair forest is built

Both stages use the strongest region score in column 971. The second stage also
uses 19 columns that the first 925 trees never split on for the shift measurements
in [shifts.ts](../features/shifts.ts). The base matrix retains the original values
in these columns to reproduce the first fit.

`continuation.npz` stores the first forest's quantized score relative to its threshold
as `prior` for each example. The trainer fits the remaining 199 trees using the
gradient of the combined prediction. The exporter rescales the first 925 trees by
0.18 and combines both stages into one forest. Inference visits its 1,124 trees once.
Keep the threshold in [features/index.ts](../features/index.ts) in sync with that scale.

The pair forest accepts scores strictly below its cutoff. For these weights the
cutoff is −0.142 by default and −0.61 when both stroke detectors exceed their
thresholds. The feature extractors also use fixed offsets in ratios to damp
responses on low-contrast backgrounds. Those offsets define the input columns
seen during training, so changing them changes what the trees measure.

The snapshot is sufficient to rebuild the weights without PNGs or an older model.
Changes to the feature extractors or region forests require regenerating the affected
matrices from the original screenshots using the [TypeScript extractors](../features).
Regenerate `prior` whenever the first fit or its decision threshold changes.

Python exports scikit-learn's fitted trees as JSON to [pack.ts](../../../scripts/pack.ts).
The shared [tree format](../../../tree-format.ts) handles quantization and Brotli compression.
Python is only needed for training.
