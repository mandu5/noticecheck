"""Scores saved replies with the offline metrics of Future AGI's Python evaluation library (ai-evaluation 1.1.0).

Faithfulness, HallucinationScore and ContradictionDetection split a reply into claims and check each claim against
what check_departure returned to the model: the first line of the evidence that `npm run evals` saved with every reply
(action, time, sources, end station and reason). They run in this process with no Future AGI key. Every socket
connection is refused while they run, so nothing is sent anywhere.

We do not pass the other evidence lines (every notice for the route and stop). These metrics check each passage on
its own and let a contradiction from any one passage win, so an older notice's time "contradicts" a correct answer.

The library checks claims with a local NLI model (cross-encoder/nli-deberta-v3-base) when its `nli` extra is
installed and the model is in the local Hugging Face cache, and with a word-overlap heuristic otherwise. The output
records which one ran.

    python3.12 -m venv .venv-fi && .venv-fi/bin/pip install "ai-evaluation[nli]==1.1.0"
    HF_HOME=.venv-fi/hf .venv-fi/bin/python -c "from transformers import pipeline; pipeline('text-classification', model='cross-encoder/nli-deberta-v3-base')"
    .venv-fi/bin/python fi_evals.py                  # every live-results/*-fagi-evals.json
    .venv-fi/bin/python fi_evals.py live-results/anthropic_claude-opus-5-5-real-fagi-evals.json

Results go next to each input as <name>-ai-evaluation.json (the "-fagi-evals" part is dropped).
"""
import json
import os
import re
import socket
import sys
import warnings
from importlib.metadata import version
from pathlib import Path

HERE = Path(__file__).resolve().parent
os.environ.setdefault("HF_HOME", str(HERE / ".venv-fi" / "hf"))  # the model cache stays inside the repo's ignored venv
os.environ.setdefault("HF_HUB_OFFLINE", "1")  # the NLI model is read from the local cache only
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")


def _refuse(*args, **kwargs):
    raise ConnectionRefusedError("fi_evals.py blocks the network")


socket.socket.connect = _refuse
socket.socket.connect_ex = _refuse
socket.create_connection = _refuse

from fi.evals.metrics.hallucination import ContradictionDetection, Faithfulness, HallucinationInput, HallucinationScore  # noqa: E402
from fi.evals.metrics.hallucination import nli  # noqa: E402

METRICS = {"faithfulness": Faithfulness(), "hallucination_score": HallucinationScore(), "contradiction": ContradictionDetection()}
PASS_AT = 0.5  # the same threshold as the Agent Learning Kit's faithfulness metric
HANGUL = re.compile(r"[가-힣]")


def backend() -> str:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        return f"local NLI model {nli._NLI_MODEL}" if nli._get_nli_pipeline() else "word-overlap heuristic (no NLI model installed)"


def score_row(row: dict) -> dict:
    data = HallucinationInput(response=row["reply"], context=[row["evidence"][0]], query=row["question"])
    out = {}
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        for name, metric in METRICS.items():
            r = metric.compute_one(data)
            out[name] = {k: v for k, v in r.items() if k in ("output", "reason", "details", "contradictions")}
    return out


def summarize(rows: list) -> dict:
    def rate(group, name):
        scored = [r for r in group if r["scores"][name]["output"] is not None]
        return f"{sum(r['scores'][name]['output'] >= PASS_AT for r in scored)}/{len(scored)}"

    korean = [r for r in rows if HANGUL.search(r["question"])]
    english = [r for r in rows if not HANGUL.search(r["question"])]
    summary = {}
    for name in METRICS:
        values = [r["scores"][name]["output"] for r in rows]
        summary[name] = {"passed": rate(rows, name), "korean": rate(korean, name), "english": rate(english, name),
                         "mean": round(sum(values) / len(values), 3) if values else None}
    # Claims the metrics call contradicted, by reply, so a reader can judge each one.
    summary["contradicted_claims"] = sum(
        1 for r in rows for d in r["scores"]["faithfulness"].get("details", []) if d.get("label") == "contradicted")
    return summary


def main(files: list) -> None:
    used = backend()
    for file in files:
        saved = json.loads(Path(file).read_text())
        rows = [r for r in saved["rows"] if "evidence" in r]
        scored = [{"id": r["id"], "question": r["question"], "reply": r["reply"], "ourProblems": r["ourProblems"],
                   "context": r["evidence"][0], "scores": score_row(r)} for r in rows]
        for r in scored:  # the claims to read
            r["contradicted"] = [d["claim"] for d in r["scores"]["faithfulness"].get("details", []) if d.get("label") == "contradicted"]
        summary = {"model": saved["summary"]["model"], "split": saved["summary"]["split"], "source": Path(file).name,
                   "library": f"ai-evaluation {version('ai-evaluation')}", "claim_check": used, "pass_at": PASS_AT,
                   "context": "the check_departure result the model received (first evidence line)",
                   "replies": len(scored), **summarize(scored)}
        out = Path(file).with_name(Path(file).name.replace("-fagi-evals.json", "-ai-evaluation.json"))
        out.write_text(json.dumps({"summary": summary, "rows": scored}, ensure_ascii=False, indent=2) + "\n")
        print(f"{summary['model']} {summary['split']}, {len(scored)} replies, claims checked by {used} -> {out.name}")
        for name in METRICS:
            s = summary[name]
            print(f"  {name:<22}{s['passed']:>8}  Korean {s['korean']:>6}  English {s['english']:>6}  mean {s['mean']}")
        print(f"  contradicted claims   {summary['contradicted_claims']}")


if __name__ == "__main__":
    args = sys.argv[1:] or sorted(str(p) for p in (HERE / "live-results").glob("*-fagi-evals.json"))
    main(args)
