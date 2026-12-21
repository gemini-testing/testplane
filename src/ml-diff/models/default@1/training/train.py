"""Rebuild default@1 from its frozen training matrices."""

import argparse
import hashlib
import json
import subprocess
from pathlib import Path

import numpy as np
from sklearn._loss.loss import HalfBinomialLoss
from sklearn.ensemble import HistGradientBoostingClassifier
from threadpoolctl import threadpool_limits


REGION_COLUMN = 971
PREFIX_SCALE = 0.18
ML_DIFF = Path(__file__).resolve().parents[3]
RECIPES = {
    "local": dict(max_iter=123, max_leaf_nodes=13, min_samples_leaf=8, learning_rate=0.117,
                  l2_regularization=0.55, max_bins=255, random_state=1315),
    "patch": dict(max_iter=140, max_leaf_nodes=19, min_samples_leaf=15, learning_rate=0.13,
                  l2_regularization=0.45, max_bins=190, random_state=105),
    "window": dict(max_iter=172, max_leaf_nodes=19, min_samples_leaf=12, learning_rate=0.13,
                   l2_regularization=0.16, max_bins=202, random_state=1516),
    "ink": dict(max_iter=150, max_leaf_nodes=19, min_samples_leaf=15, learning_rate=0.13,
                l2_regularization=0.10, max_bins=190, random_state=234),
    "component": dict(max_iter=205, max_leaf_nodes=19, min_samples_leaf=6, learning_rate=0.13,
                      l2_regularization=0.16, max_bins=244, random_state=328),
    "region": dict(max_iter=215, max_leaf_nodes=19, min_samples_leaf=10, learning_rate=0.129,
                   l2_regularization=0.75, max_bins=244, random_state=202),
    "pair": dict(max_iter=925, max_leaf_nodes=31, min_samples_leaf=5, learning_rate=0.13,
                 l2_regularization=0.16, max_bins=244, random_state=167),
    "continuation": dict(max_iter=199, max_leaf_nodes=23, min_samples_leaf=6, learning_rate=0.165,
                         l2_regularization=1, max_bins=117, random_state=293, max_features=0.72),
}


class ContinuedLoss(HalfBinomialLoss):
    """Fit the remaining trees to errors of the scaled first-stage forest."""

    def gradient_hessian(self, *, raw_prediction, **params):
        prediction = raw_prediction + self.prefix.reshape(raw_prediction.shape)

        return super().gradient_hessian(raw_prediction=prediction, **params)


class ContinuedBoosting(HistGradientBoostingClassifier):
    def _get_loss(self, sample_weight):
        loss = ContinuedLoss(sample_weight=sample_weight)
        loss.prefix = self.prefix

        return loss


def export_tree(nodes, index=0):
    node = nodes[index]
    if node["is_leaf"]:
        return {"value": float(node["value"])}

    return {
        "feature": int(node["feature_idx"]),
        "threshold": float(node["num_threshold"]),
        "left": export_tree(nodes, node["left"]),
        "right": export_tree(nodes, node["right"]),
    }


def train(dataset, name):
    with np.load(dataset / f"{name}.npz", allow_pickle=False) as data:
        X, y, w = data["X"], data["y"], data["w"]

        params = dict(RECIPES[name], early_stopping=False)

        if name in ("pair", "continuation"):
            # Stronger region evidence must never make acceptance more likely.
            constraints = np.zeros(X.shape[1], dtype=int)
            constraints[REGION_COLUMN] = 1
            params["monotonic_cst"] = constraints

        if name == "continuation":
            model = ContinuedBoosting(**params)
            model.prefix = data["prior"] * PREFIX_SCALE
        else:
            model = HistGradientBoostingClassifier(**params)

    print(f"Training {name} on {len(y):,} rows with {X.shape[1]} features", flush=True)
    with threadpool_limits(limits=3 if name in ("local", "region", "continuation") else 4):
        model.fit(X, y, sample_weight=w)

    # Binary boosting has one tree per iteration. Its leaves already include the learning rate.
    return {
        "base": float(model._baseline_prediction[0, 0]),
        "trees": [export_tree(tree.nodes) for (tree,) in model._predictors],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.output.exists():
        parser.error(f"Refusing to overwrite {args.output}")

    forests = {name: train(args.dataset, name) for name in RECIPES}
    forests["continuation"]["scale"] = PREFIX_SCALE
    weights = subprocess.check_output(
        ["node", "-r", "ts-node/register", ML_DIFF / "scripts/pack.ts"],
        cwd=ML_DIFF.parents[1],
        input=json.dumps(forests, allow_nan=False).encode(),
    )
    with args.output.open("xb") as file:
        file.write(weights)

    print(f"{hashlib.sha256(weights).hexdigest()}  {args.output}")


if __name__ == "__main__":
    main()
