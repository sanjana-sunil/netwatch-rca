"""Data layer for the NetWatch-RCA dashboard.

Reads the CSV files written by the experiment pipeline (main.py, the
anomaly_detection package and the scripts/ folder) and turns them into the
summaries the dashboard displays.

Nothing in this module writes files. The pipeline scripts stay the only
producers of data; the dashboard only reads what they left behind.
"""

import math
import sys
import threading
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
LOGS = ROOT / "logs"

# Reuse the pipeline's own label clean-up so the dashboard groups faults
# exactly the way prepare_bn_dataset.py does.
sys.path.insert(0, str(ROOT))
from scripts.prepare_bn_dataset import (  # noqa: E402
    ABNORMAL_RATIO,
    MIN_VALID_MEASUREMENTS,
    normalize_fault,
)

# Raw telemetry files and the traffic condition each implies when the file
# has no traffic_condition column (baseline.csv predates that column).
RAW_FILES = [
    ("baseline.csv", "idle"),
    ("loaded_baseline.csv", "tcp"),
    ("udp_baseline.csv", "udp"),
    ("experiments.csv", "idle"),
]

CONDITIONS = ["idle", "tcp", "udp"]

CONDITION_INFO = {
    "idle": "No background traffic. Only the measurement pings run.",
    "tcp": "Three parallel iperf3 TCP flows run in the background.",
    "udp": "Three parallel iperf3 UDP flows at 5 Mbit/s each.",
}

# Fixed display order. Colour slots follow this order (see style.css).
FAULT_ORDER = [
    "normal",
    "inter_switch_link_failure",
    "high_latency",
    "packet_loss",
    "bandwidth_limitation",
]

# Mirrors FAULTS in main.py and the constants in scripts/inject_faults.py.
# main.py cannot be imported here because it imports Mininet.
FAULT_INFO = {
    "normal": {
        "label": "Healthy",
        "injected": "Nothing injected. A healthy reference run.",
        "mechanism": "",
    },
    "inter_switch_link_failure": {
        "label": "Link failure",
        "injected": "The Switch1–Switch2 link is taken down.",
        "mechanism": 'net.configLinkStatus("Switch1", "Switch2", "down")',
    },
    "high_latency": {
        "label": "High latency",
        "injected": "100 ms delay with 10 ms jitter on both ends of the inter-switch link.",
        "mechanism": "tc netem delay 100ms 10ms on Switch1-eth3 and Switch2-eth1",
    },
    "packet_loss": {
        "label": "Packet loss",
        "injected": "10 % of packets dropped on both ends of the inter-switch link.",
        "mechanism": "tc netem loss 10% on Switch1-eth3 and Switch2-eth1",
    },
    "bandwidth_limitation": {
        "label": "Bandwidth limit",
        "injected": "Inter-switch bandwidth cut from 50 Mbit/s to 5 Mbit/s.",
        "mechanism": "tc class change ... htb rate 5mbit on Switch1-eth3 and Switch2-eth1",
    },
}

# The five yes/no symptoms built by prepare_bn_dataset.py.
SYMPTOMS = [
    ("high_rtt", "High round-trip time", "RTT above its healthy threshold"),
    ("high_jitter", "High jitter", "Jitter above its healthy threshold"),
    ("high_packet_loss", "High packet loss", "Loss above its healthy threshold"),
    ("path_unreachable", "Path unreachable", "Pings got no reply at all"),
    ("inter_switch_link_down", "Inter-switch link down", "Switch1-eth3 / Switch2-eth1 reported down"),
]

PATH_METRICS = [
    ("rtt_avg_ms", "RTT", "ms"),
    ("jitter_ms", "Jitter", "ms"),
    ("packet_loss_pct", "Loss", "%"),
    ("path_reachability", "Reachable", "%"),
]

HOSTS_SWITCH = {"Host1": "Switch1", "Host2": "Switch1", "Host3": "Switch2", "Host4": "Switch2"}
INTER_SWITCH_PORTS = ["Switch1:Switch1-eth3", "Switch2:Switch2-eth1"]
# Switch-port counters exist in every telemetry file, unlike the iperf3
# throughput_mbps rows, which are per flow in baselines but per port in
# experiments.csv. tx on Switch1-eth3 is the traffic crossing to Switch2.
INTER_SWITCH_THROUGHPUT_ENTITY = "Switch1:Switch1-eth3"
INTER_SWITCH_THROUGHPUT_METRIC = "tx_throughput_mbps"

# Threshold method used to build data/thresholds.csv
# (anomaly_detection/calculate_thresholds.py: mean + 3 standard deviations).
ACTIVE_THRESHOLD_METHOD = "mean_3std"


# --------------------------------------------------------------------------
# small helpers
# --------------------------------------------------------------------------

def py(value):
    """Convert pandas / numpy scalars into JSON-safe Python values."""
    if value is None:
        return None
    if isinstance(value, str):
        return value
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    if hasattr(value, "item"):
        value = value.item()
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
        return None
    return value


def records(df):
    return [{k: py(v) for k, v in row.items()} for row in df.to_dict(orient="records")]


def read_csv(path):
    if not path.exists() or path.stat().st_size == 0:
        return None
    return pd.read_csv(path, dtype=str, keep_default_na=False)


def clean_fault(value):
    value = (value or "").strip()
    return normalize_fault(value) if value else "normal"


def fault_sort_key(fault):
    return FAULT_ORDER.index(fault) if fault in FAULT_ORDER else len(FAULT_ORDER)


def is_cross_switch(entity_name):
    """True for host pairs whose traffic must cross the Switch1–Switch2 link."""
    if "->" not in entity_name:
        return False
    src, dst = entity_name.split("->", 1)
    return HOSTS_SWITCH.get(src) != HOSTS_SWITCH.get(dst)


def median_or_none(series):
    series = series.dropna()
    return float(series.median()) if len(series) else None


# --------------------------------------------------------------------------
# loading
# --------------------------------------------------------------------------

def load_raw():
    frames = []
    for name, default_condition in RAW_FILES:
        df = read_csv(DATA / name)
        if df is None or df.empty:
            continue
        if "traffic_condition" not in df.columns:
            df["traffic_condition"] = ""
        df["traffic_condition"] = df["traffic_condition"].where(
            df["traffic_condition"] != "", default_condition
        )
        df["source_file"] = name
        frames.append(df)

    raw = pd.concat(frames, ignore_index=True)
    raw["value"] = pd.to_numeric(raw["metric_value"], errors="coerce")
    raw["fault"] = raw["fault_type"].map(clean_fault)
    raw["healthy"] = raw["mode"] != "experiment"
    return raw


def load_all():
    raw = load_raw()

    log = read_csv(LOGS / "experiments_log.csv")
    rca = read_csv(DATA / "rca_results.csv")
    bn = read_csv(DATA / "bn_dataset.csv")
    anomalies = read_csv(DATA / "anomalies.csv")
    thresholds = read_csv(DATA / "thresholds.csv")
    comparison = read_csv(DATA / "threshold_method_comparison.csv")
    # Written by scripts/train_bayesian_network.py (5-fold cross-validation).
    cv = read_csv(DATA / "bn_cv_predictions.csv")
    if cv is not None:
        cv = cv.rename(columns={"predicted_fault": "cv_predicted", "confidence": "cv_confidence", "fold": "cv_fold"})
        cv["cv_predicted"] = cv["cv_predicted"].map(clean_fault)
        cv["cv_confidence"] = pd.to_numeric(cv["cv_confidence"], errors="coerce")
        cv["cv_fold"] = pd.to_numeric(cv["cv_fold"], errors="coerce")

    for df in (rca, bn):
        if df is not None:
            df.columns = [c.strip() for c in df.columns]

    if rca is not None:
        rca["bn_confidence"] = pd.to_numeric(rca["bn_confidence"], errors="coerce")
        for col in ("actual_fault", "predicted_fault", "rule_based_root_cause"):
            rca[col] = rca[col].map(clean_fault)

    if bn is not None:
        bn["fault"] = bn["fault_type"].map(clean_fault)

    if thresholds is not None:
        thresholds["threshold"] = pd.to_numeric(thresholds["threshold"], errors="coerce")
        thresholds["mean"] = pd.to_numeric(thresholds["mean"], errors="coerce")

    if comparison is not None:
        for col in ("items_tested", "items_flagged", "rate_percent"):
            comparison[col] = pd.to_numeric(comparison[col], errors="coerce")

    if anomalies is not None:
        anomalies["value"] = pd.to_numeric(anomalies["metric_value"], errors="coerce")
        anomalies["threshold_num"] = pd.to_numeric(anomalies["threshold"], errors="coerce")

    data = {
        "raw": raw,
        "log": log,
        "rca": rca,
        "bn": bn,
        "anomalies": anomalies,
        "thresholds": thresholds,
        "comparison": comparison,
        "cv": cv,
    }
    data["sessions"] = build_sessions(data)
    data["healthy_paths"] = build_healthy_path_reference(raw)
    data["as_of"] = py(raw["timestamp"].max())
    return data


class Store:
    """Caches the loaded data and reloads it when any CSV changes on disk."""

    def __init__(self):
        self._lock = threading.Lock()
        self._stamp = None
        self._data = None

    @staticmethod
    def _stamp_now():
        files = list(DATA.glob("*.csv")) + list(LOGS.glob("*.csv"))
        return tuple(sorted((f.name, f.stat().st_mtime) for f in files))

    def get(self):
        stamp = self._stamp_now()
        with self._lock:
            if self._data is None or stamp != self._stamp:
                self._data = load_all()
                self._stamp = stamp
            return self._data


# --------------------------------------------------------------------------
# sessions
# --------------------------------------------------------------------------

def build_sessions(data):
    raw = data["raw"]

    sessions = (
        raw.groupby("experiment_id", sort=False)
        .agg(
            mode=("mode", "first"),
            condition=("traffic_condition", "first"),
            fault=("fault", "first"),
            started=("timestamp", "min"),
            ended=("timestamp", "max"),
            rows=("metric_name", "size"),
            source_file=("source_file", "first"),
        )
        .reset_index()
    )

    # One measurement round pings every host pair once, so rounds =
    # RTT rows divided by the number of host pairs in the session.
    rtt = raw[raw["metric_name"] == "rtt_avg_ms"].groupby("experiment_id")
    samples = (rtt.size() / rtt["entity_name"].nunique()).round().astype(int).rename("samples")
    sessions = sessions.merge(samples, on="experiment_id", how="left")

    span = pd.to_datetime(sessions["ended"]) - pd.to_datetime(sessions["started"])
    sessions["span_seconds"] = span.dt.total_seconds()

    log = data["log"]
    if log is not None:
        log_cols = ["experiment_id", "target", "status", "duration_seconds", "description"]
        sessions = sessions.merge(
            log.drop_duplicates("experiment_id", keep="last")[log_cols],
            on="experiment_id",
            how="left",
        )
        sessions["duration_seconds"] = pd.to_numeric(sessions["duration_seconds"], errors="coerce")
    else:
        for col in ("target", "status", "description"):
            sessions[col] = None
        sessions["duration_seconds"] = float("nan")

    rca = data["rca"]
    if rca is not None:
        sessions = sessions.merge(
            rca[["experiment_id", "predicted_fault", "bn_confidence",
                 "rule_based_root_cause", "supporting_evidence"]],
            on="experiment_id",
            how="left",
        )
    else:
        for col in ("predicted_fault", "bn_confidence", "rule_based_root_cause", "supporting_evidence"):
            sessions[col] = None

    bn = data["bn"]
    symptom_cols = [s[0] for s in SYMPTOMS]
    if bn is not None:
        sessions = sessions.merge(
            bn[["experiment_id"] + symptom_cols], on="experiment_id", how="left"
        )
    else:
        for col in symptom_cols:
            sessions[col] = None

    anomalies = data["anomalies"]
    if anomalies is not None:
        counts = anomalies.groupby("experiment_id").size().rename("anomaly_count")
        sessions = sessions.merge(counts, on="experiment_id", how="left")
    else:
        sessions["anomaly_count"] = float("nan")

    cv = data["cv"]
    if cv is not None:
        sessions = sessions.merge(
            cv[["experiment_id", "cv_predicted", "cv_confidence", "cv_fold"]], on="experiment_id", how="left"
        )
    else:
        for col in ("cv_predicted", "cv_confidence", "cv_fold"):
            sessions[col] = None

    threshold_conditions = set()
    if data["thresholds"] is not None:
        threshold_conditions = set(data["thresholds"]["traffic_condition"])

    sessions["diagnosed"] = sessions["predicted_fault"].notna()
    sessions["bn_correct"] = sessions["diagnosed"] & (sessions["predicted_fault"] == sessions["fault"])
    sessions["rule_correct"] = sessions["diagnosed"] & (sessions["rule_based_root_cause"] == sessions["fault"])
    sessions["cv_correct"] = sessions["cv_predicted"].notna() & (sessions["cv_predicted"] == sessions["fault"])
    sessions["not_diagnosed_reason"] = sessions.apply(
        lambda row: not_diagnosed_reason(row, threshold_conditions), axis=1
    )
    sessions["not_diagnosed_kind"] = sessions.apply(
        lambda row: not_diagnosed_kind(row, threshold_conditions), axis=1
    )

    sessions["fault_rank"] = sessions["fault"].map(fault_sort_key)
    sessions = sessions.sort_values("started", ascending=False)
    return sessions


NOT_DIAGNOSED_KINDS = [
    ("no_baseline", "No healthy baseline"),
    ("not_modelled", "Fault not modelled"),
    ("incomplete", "Run incomplete"),
    ("other", "Other"),
]


def not_diagnosed_kind(row, threshold_conditions):
    """Short category for why a session has no diagnosis (mirrors not_diagnosed_reason)."""
    if row["diagnosed"]:
        return None
    if row["condition"] not in threshold_conditions:
        return "no_baseline"
    if row["fault"] == "bandwidth_limitation":
        return "not_modelled"
    if isinstance(row["status"], str) and row["status"] != "completed":
        return "incomplete"
    return "other"


def not_diagnosed_reason(row, threshold_conditions):
    if row["diagnosed"]:
        return None
    if row["condition"] not in threshold_conditions:
        return (
            f"There are no healthy thresholds for {row['condition'].upper()} traffic "
            f"(no healthy {row['condition'].upper()} baseline has been collected), so the "
            f"detection and RCA stages skip these sessions."
        )
    if row["fault"] == "bandwidth_limitation":
        return "Bandwidth limitation is not one of the faults the Bayesian Network models."
    if isinstance(row["status"], str) and row["status"] != "completed":
        return (
            f"The run is marked ‘{row['status']}’ in experiments_log.csv, and "
            f"prepare_bn_dataset.py only uses completed runs."
        )
    return "This session is not in data/bn_dataset.csv, so the RCA stage never saw it."


def session_label(row):
    return FAULT_INFO.get(row["fault"], {}).get("label", row["fault"])


# --------------------------------------------------------------------------
# reference values from healthy runs
# --------------------------------------------------------------------------

def session_path_values(rows):
    """Median of each path metric per path for one session's rows."""
    paths = rows[rows["entity_type"] == "path"]
    out = {}
    for (entity, metric), group in paths.groupby(["entity_name", "metric_name"]):
        values = group["value"]
        if metric == "path_reachability":
            values = values.dropna()
            val = float(values.mean() * 100) if len(values) else None
        else:
            val = median_or_none(values)
        out[(entity, metric)] = {
            "value": val,
            "samples": int(len(group)),
            "missing": int(group["value"].isna().sum()),
        }
    return out


def build_healthy_path_reference(raw):
    """Typical healthy value per (condition, path, metric).

    First a median per session, then the median across healthy sessions,
    so one long baseline run cannot dominate.
    """
    healthy = raw[raw["healthy"] & (raw["entity_type"] == "path")]
    ref = {}
    for condition, cond_rows in healthy.groupby("traffic_condition"):
        per_session = []
        for _, rows in cond_rows.groupby("experiment_id"):
            for key, info in session_path_values(rows).items():
                per_session.append((key, info["value"]))
        frame = pd.DataFrame(per_session, columns=["key", "value"])
        for key, group in frame.groupby("key"):
            ref[(condition,) + key] = median_or_none(group["value"])
    return ref


# --------------------------------------------------------------------------
# overview
# --------------------------------------------------------------------------

def rate(numerator, denominator):
    return {
        "numerator": int(numerator),
        "denominator": int(denominator),
        "pct": (100.0 * numerator / denominator) if denominator else None,
    }


def detection_stats(data, condition):
    comparison = data["comparison"]
    out = {"detection": None, "false_alarm_measurement": None, "false_alarm_session": None}
    if comparison is None:
        return out
    rows = comparison[
        (comparison["method"] == ACTIVE_THRESHOLD_METHOD)
        & (comparison["traffic_condition"] == condition)
    ]
    det = rows[rows["result_type"] == "fault_detection_coverage"]
    if len(det):
        out["detection"] = rate(det["items_flagged"].sum(), det["items_tested"].sum())
        out["detection_by_fault"] = [
            {"fault": clean_fault(r["category"]), **rate(r["items_flagged"], r["items_tested"])}
            for _, r in det.iterrows()
        ]
    fp = rows[rows["result_type"] == "healthy_false_positive_rate"]
    for level, key in (("measurement", "false_alarm_measurement"), ("session", "false_alarm_session")):
        hit = fp[fp["evaluation_level"] == level]
        if len(hit):
            out[key] = rate(hit["items_flagged"].sum(), hit["items_tested"].sum())
    return out


def overview(data, condition):
    sessions = data["sessions"]
    cond = sessions[sessions["condition"] == condition]
    diagnosed = cond[cond["diagnosed"]]

    kpis = {
        "collected": int(len(cond)),
        "healthy_collected": int((cond["fault"] == "normal").sum()),
        "fault_collected": int((cond["fault"] != "normal").sum()),
        "diagnosed": int(len(diagnosed)),
        "coverage": rate(len(diagnosed), len(cond)),
        "bn_accuracy": rate(diagnosed["bn_correct"].sum(), len(diagnosed)) if len(diagnosed) else None,
        "rule_accuracy": rate(diagnosed["rule_correct"].sum(), len(diagnosed)) if len(diagnosed) else None,
        "agreement": rate(
            (diagnosed["predicted_fault"] == diagnosed["rule_based_root_cause"]).sum(), len(diagnosed)
        ) if len(diagnosed) else None,
        "confidence_values": sorted({round(float(c), 4) for c in diagnosed["bn_confidence"].dropna()}),
        "rules_disagree": int((diagnosed["predicted_fault"] != diagnosed["rule_based_root_cause"]).sum()),
    }
    held_out = cond[cond["cv_predicted"].notna()]
    kpis["cv_accuracy"] = rate(held_out["cv_correct"].sum(), len(held_out)) if len(held_out) else None
    kpis["cv_available"] = data["cv"] is not None
    kpis.update(detection_stats(data, condition))

    return {
        "condition": condition,
        "condition_info": CONDITION_INFO.get(condition, ""),
        "kpis": kpis,
        "pipeline": pipeline_counts(data),
        "fingerprint": fingerprint(data, condition),
        "confusion": confusion(diagnosed),
        "impact": impact(data, condition),
        "coverage": coverage_grid(sessions),
        "by_condition": results_by_condition(sessions),
        "notes": data_quality_notes(data),
    }


def pipeline_counts(data):
    raw = data["raw"]
    count = lambda df: int(len(df)) if df is not None else 0  # noqa: E731
    return [
        {"step": "Telemetry", "file": "baseline / loaded_baseline / experiments.csv",
         "value": int(raw["experiment_id"].nunique()), "unit": "sessions",
         "detail": f"{len(raw):,} measurement rows, about every 2 s per session"},
        {"step": "Thresholds", "file": "thresholds.csv", "value": count(data["thresholds"]),
         "unit": "limits", "detail": "mean + 3σ of healthy runs, per traffic condition, path and metric"},
        {"step": "Anomalies", "file": "anomalies.csv", "value": count(data["anomalies"]),
         "unit": "flagged readings", "detail": "readings over a limit or reporting a down state"},
        {"step": "Symptoms", "file": "bn_dataset.csv", "value": count(data["bn"]),
         "unit": "sessions", "detail": f"five yes/no symptoms, ‘yes’ if ≥ {int(ABNORMAL_RATIO * 100)} % of readings are abnormal"},
        {"step": "Diagnosis", "file": "rca_results.csv", "value": count(data["rca"]),
         "unit": "sessions", "detail": "Bayesian Network prediction and a rule-based cause"},
    ]


def fingerprint(data, condition):
    bn = data["bn"]
    if bn is None:
        return {"rows": [], "symptoms": []}
    rows = bn[bn["traffic_condition"] == condition]
    out = []
    for fault, group in sorted(rows.groupby("fault"), key=lambda kv: fault_sort_key(kv[0])):
        cells = []
        for key, _, _ in SYMPTOMS:
            values = group[key].str.strip().str.lower()
            cells.append({
                "symptom": key,
                "yes": int((values == "yes").sum()),
                "no": int((values == "no").sum()),
                "unknown": int((values == "unknown").sum()),
            })
        out.append({"fault": fault, "sessions": int(len(group)), "cells": cells})
    return {
        "rows": out,
        "symptoms": [{"key": k, "label": l, "help": h} for k, l, h in SYMPTOMS],
    }


def confusion(diagnosed):
    if not len(diagnosed):
        return None
    # Prefer the held-out (cross-validated) predictions for the network:
    # they show how it does on sessions it did not learn from.
    use_cv = diagnosed["cv_predicted"].notna().all()
    bn_column = "cv_predicted" if use_cv else "predicted_fault"
    labels = sorted(
        set(diagnosed["fault"]) | set(diagnosed[bn_column]) | set(diagnosed["rule_based_root_cause"]),
        key=fault_sort_key,
    )

    def matrix(column):
        return [
            [int(((diagnosed["fault"] == actual) & (diagnosed[column] == pred)).sum()) for pred in labels]
            for actual in labels
        ]

    return {
        "labels": labels,
        "bn": matrix(bn_column),
        "bn_source": "cross_validated" if use_cv else "in_sample",
        "rules": matrix("rule_based_root_cause"),
    }


def impact(data, condition):
    """How each fault moved the cross-switch path metrics, against healthy runs."""
    raw = data["raw"]
    cond = raw[raw["traffic_condition"] == condition]
    cross = cond[(cond["entity_type"] == "path") & cond["entity_name"].map(is_cross_switch)]
    throughput = cond[
        (cond["entity_name"] == INTER_SWITCH_THROUGHPUT_ENTITY)
        & (cond["metric_name"] == INTER_SWITCH_THROUGHPUT_METRIC)
    ]

    metrics = [
        ("rtt_avg_ms", "Round-trip time", "ms", "log"),
        ("jitter_ms", "Jitter", "ms", "log"),
        ("packet_loss_pct", "Packet loss", "%", "linear"),
        ("path_reachability", "Probes answered", "%", "linear"),
    ]
    if condition != "idle" and len(throughput.dropna(subset=["value"])):
        metrics.append(("throughput", "Traffic crossing Switch1 → Switch2", "Mbit/s", "linear"))

    faults = sorted(cond["fault"].unique(), key=fault_sort_key)
    out = {"faults": [], "metrics": [], "has_healthy": "normal" in faults}

    for fault in faults:
        fault_ids = cond.loc[cond["fault"] == fault, "experiment_id"].unique()
        out["faults"].append({"fault": fault, "sessions": int(len(fault_ids))})

    for metric, label, unit, scale in metrics:
        source = throughput if metric == "throughput" else cross[cross["metric_name"] == metric]
        values = []
        for fault in faults:
            rows = source[source["fault"] == fault]
            per_session = []
            no_reply = 0
            for _, srows in rows.groupby("experiment_id"):
                vals = srows["value"].dropna()
                if metric == "path_reachability":
                    if len(vals):
                        per_session.append(float(vals.mean() * 100))
                elif len(vals):
                    per_session.append(float(vals.median()))
                else:
                    no_reply += 1
            values.append({
                "fault": fault,
                "value": float(pd.Series(per_session).median()) if per_session else None,
                "min": min(per_session) if per_session else None,
                "max": max(per_session) if per_session else None,
                "sessions": len(per_session),
                "no_reply_sessions": no_reply,
            })
        out["metrics"].append({"metric": metric, "label": label, "unit": unit, "scale": scale, "values": values})
    return out


def results_by_condition(sessions):
    """Accuracy of each method and the reasons sessions were skipped, per traffic condition."""
    out = []
    for condition in CONDITIONS:
        cond = sessions[sessions["condition"] == condition]
        diagnosed = cond[cond["diagnosed"]]
        held_out = cond[cond["cv_predicted"].notna()]
        skipped = cond[~cond["diagnosed"]]["not_diagnosed_kind"].value_counts().to_dict()
        out.append({
            "condition": condition,
            "collected": int(len(cond)),
            "diagnosed": int(len(diagnosed)),
            "skipped": [
                {"kind": kind, "label": label, "count": int(skipped.get(kind, 0))}
                for kind, label in NOT_DIAGNOSED_KINDS
            ],
            "cv_accuracy": rate(held_out["cv_correct"].sum(), len(held_out)) if len(held_out) else None,
            "bn_accuracy": rate(diagnosed["bn_correct"].sum(), len(diagnosed)) if len(diagnosed) else None,
            "rule_accuracy": rate(diagnosed["rule_correct"].sum(), len(diagnosed)) if len(diagnosed) else None,
        })
    return out


def coverage_grid(sessions):
    grid = []
    for fault in sorted(sessions["fault"].unique(), key=fault_sort_key):
        row = {"fault": fault, "cells": []}
        for condition in CONDITIONS:
            subset = sessions[(sessions["fault"] == fault) & (sessions["condition"] == condition)]
            row["cells"].append({
                "condition": condition,
                "collected": int(len(subset)),
                "diagnosed": int(subset["diagnosed"].sum()),
            })
        grid.append(row)
    return {"conditions": CONDITIONS, "rows": grid}


def data_quality_notes(data):
    notes = []
    sessions = data["sessions"]
    log = data["log"]

    if log is not None:
        with_data = set(sessions["experiment_id"])
        orphan = log[~log["experiment_id"].isin(with_data)]
        if len(orphan):
            first = orphan["start_time"].min()[:10]
            last = orphan["start_time"].max()[:10]
            notes.append({
                "level": "info",
                "title": f"{len(orphan)} logged runs have no telemetry",
                "body": f"experiments_log.csv lists runs from {first} to {last} whose measurements are "
                        f"no longer in experiments.csv. They are left out of every chart.",
            })
        raw_labels = sorted({f for f in log["fault_type"] if f.strip() and normalize_fault(f) != f.strip()})
        if raw_labels:
            notes.append({
                "level": "info",
                "title": "Older log rows use different fault names",
                "body": "Labels such as " + ", ".join(f"‘{l}’" for l in raw_labels)
                        + " are normalised with normalize_fault() from prepare_bn_dataset.py.",
            })
        bad = log[(log["status"] != "completed") & log["experiment_id"].isin(with_data)]
        if len(bad):
            notes.append({
                "level": "warn",
                "title": f"{len(bad)} session did not complete" if len(bad) == 1
                         else f"{len(bad)} sessions did not complete",
                "body": "Their status in experiments_log.csv is "
                        + ", ".join(sorted(set(bad["status"]))) + ". Their data is shown but may be partial.",
            })

    if not (DATA / "udp_baseline.csv").exists():
        notes.append({
            "level": "warn",
            "title": "No healthy UDP baseline",
            "body": "data/udp_baseline.csv does not exist, so UDP fault runs have nothing to be compared against.",
        })

    pending = sessions[~sessions["diagnosed"]]
    if len(pending):
        by_cond = pending.groupby("condition").size().to_dict()
        notes.append({
            "level": "warn",
            "title": f"{len(pending)} of {len(sessions)} sessions have no diagnosis",
            "body": "Not yet analysed: " + ", ".join(f"{v} {k.upper()}" for k, v in sorted(by_cond.items()))
                    + ". The RCA stage needs healthy thresholds for the traffic condition, a completed run, "
                      "and one of the three faults the network models.",
        })

    bn = data["bn"]
    if bn is not None:
        unknown = bn[(bn[[s[0] for s in SYMPTOMS]] == "unknown").any(axis=1)]
        if len(unknown):
            notes.append({
                "level": "info",
                "title": f"{len(unknown)} session has unmeasurable symptoms" if len(unknown) == 1
                         else f"{len(unknown)} sessions have unmeasurable symptoms",
                "body": f"Symptoms are ‘unknown’ when fewer than {MIN_VALID_MEASUREMENTS} valid readings exist, "
                        f"e.g. RTT during a full outage. The network then decides on the remaining symptoms.",
            })
    return notes


# --------------------------------------------------------------------------
# session list and detail
# --------------------------------------------------------------------------

SESSION_LIST_COLUMNS = [
    "experiment_id", "mode", "condition", "fault", "started", "span_seconds", "duration_seconds",
    "samples", "status", "diagnosed", "predicted_fault", "bn_confidence",
    "rule_based_root_cause", "bn_correct", "rule_correct", "anomaly_count",
]


def session_list(data):
    return records(data["sessions"][SESSION_LIST_COLUMNS])


def session_detail(data, experiment_id):
    sessions = data["sessions"]
    match = sessions[sessions["experiment_id"] == experiment_id]
    if match.empty:
        return None
    row = match.iloc[0]
    info = {k: py(v) for k, v in row.items()}
    info["evidence"] = [e.strip() for e in (row["supporting_evidence"] or "").split(";") if e.strip()] \
        if isinstance(row["supporting_evidence"], str) else []

    raw = data["raw"]
    rows = raw[raw["experiment_id"] == experiment_id]
    condition = row["condition"]

    thresholds = {}
    if data["thresholds"] is not None:
        t = data["thresholds"]
        for _, tr in t[t["traffic_condition"] == condition].iterrows():
            thresholds[(tr["entity_name"], tr["metric_name"])] = py(tr["threshold"])

    values = session_path_values(rows)
    ref = data["healthy_paths"]
    paths = sorted(rows.loc[rows["entity_type"] == "path", "entity_name"].unique())
    heat = []
    for path in paths:
        cells = []
        for metric, _, _ in PATH_METRICS:
            v = values.get((path, metric), {"value": None, "samples": 0, "missing": 0})
            cells.append({
                "metric": metric,
                "value": v["value"],
                "samples": v["samples"],
                "missing": v["missing"],
                "healthy": ref.get((condition, path, metric)),
                "threshold": thresholds.get((path, metric)),
            })
        heat.append({"path": path, "cross_switch": is_cross_switch(path), "cells": cells})

    # Every individual reading per host pair, in time order, for the strip chart.
    readings = {}
    path_rows = rows[rows["entity_type"] == "path"].sort_values("timestamp")
    for metric in ("rtt_avg_ms", "jitter_ms", "packet_loss_pct"):
        metric_rows = path_rows[path_rows["metric_name"] == metric]
        readings[metric] = [
            {
                "path": path,
                "cross_switch": is_cross_switch(path),
                "values": [py(v) for v in metric_rows.loc[metric_rows["entity_name"] == path, "value"]],
                "healthy": ref.get((condition, path, metric)),
                "threshold": thresholds.get((path, metric)),
            }
            for path in paths
        ]

    ports = []
    status_rows = rows[rows["entity_name"].isin(INTER_SWITCH_PORTS) & (rows["metric_name"] == "oper_status")]
    for port in INTER_SWITCH_PORTS:
        r = status_rows[status_rows["entity_name"] == port]["metric_value"].str.lower()
        ports.append({"port": port, "readings": int(len(r)), "down": int((r == "down").sum())})

    anomaly_groups = []
    anomaly_rows = []
    anomalies = data["anomalies"]
    if anomalies is not None:
        a = anomalies[anomalies["experiment_id"] == experiment_id]
        for metric, group in sorted(a.groupby("metric_name"), key=lambda kv: -len(kv[1])):
            anomaly_groups.append({
                "metric": metric,
                "count": int(len(group)),
                "entities": sorted(group["entity_name"].unique()),
                "reason": group["anomaly_reason"].iloc[0],
            })
        anomaly_rows = records(a[["timestamp", "entity_name", "metric_name", "metric_value",
                                  "unit", "threshold", "anomaly_reason"]].head(500))

    return {
        "session": info,
        "fault_info": FAULT_INFO.get(row["fault"], {}),
        "condition_info": CONDITION_INFO.get(condition, ""),
        "symptoms": [{"key": k, "label": l, "help": h} for k, l, h in SYMPTOMS],
        "metrics": [{"metric": m, "label": l, "unit": u} for m, l, u in PATH_METRICS],
        "heat": heat,
        "readings": readings,
        "has_thresholds": bool(thresholds),
        "has_healthy_reference": any(k[0] == condition for k in ref),
        "ports": ports,
        "anomaly_groups": anomaly_groups,
        "anomalies": anomaly_rows,
    }


# --------------------------------------------------------------------------
# method page
# --------------------------------------------------------------------------

def methods(data):
    comparison = data["comparison"]
    rows = records(comparison) if comparison is not None else []
    for r in rows:
        r["category"] = clean_fault(r["category"]) if r["category"] != "healthy" else "healthy"
    return {
        "comparison": rows,
        "active_method": ACTIVE_THRESHOLD_METHOD,
        "symptoms": [{"key": k, "label": l, "help": h} for k, l, h in SYMPTOMS],
        "abnormal_ratio": ABNORMAL_RATIO,
        "min_valid": MIN_VALID_MEASUREMENTS,
        "rca_sessions": int(len(data["rca"])) if data["rca"] is not None else 0,
        "cv": cv_summary(data),
        "diagnosed_conditions": sorted(
            set(data["sessions"].loc[data["sessions"]["diagnosed"], "condition"]), key=CONDITIONS.index
        ),
        "threshold_conditions": sorted(
            set(data["thresholds"]["traffic_condition"]) if data["thresholds"] is not None else set(),
            key=CONDITIONS.index,
        ),
        "tcp_cross_switch_mbps": healthy_cross_switch_throughput(data, "tcp"),
    }


def cv_summary(data):
    """Per-class recall from the held-out predictions, plus the overall rate."""
    cv = data["cv"]
    if cv is None:
        return None
    classes = []
    for fault, group in sorted(cv.groupby("actual_fault"), key=lambda kv: fault_sort_key(clean_fault(kv[0]))):
        correct = (group["cv_predicted"] == clean_fault(fault)).sum()
        classes.append({"fault": clean_fault(fault), **rate(correct, len(group))})
    correct_all = (cv["cv_predicted"] == cv["actual_fault"].map(clean_fault)).sum()
    abstained = (cv["cv_predicted"] == "insufficient_evidence").sum()
    return {
        "overall": rate(correct_all, len(cv)),
        "abstained": int(abstained),
        "folds": int(cv["cv_fold"].nunique()),
        "classes": classes,
        "confidence_values": sorted({round(float(c), 4) for c in cv["cv_confidence"].dropna()}),
    }


def healthy_cross_switch_throughput(data, condition):
    raw = data["raw"]
    rows = raw[
        raw["healthy"]
        & (raw["traffic_condition"] == condition)
        & (raw["entity_name"] == INTER_SWITCH_THROUGHPUT_ENTITY)
        & (raw["metric_name"] == INTER_SWITCH_THROUGHPUT_METRIC)
    ]
    return median_or_none(rows["value"])


def meta(data):
    return {
        "as_of": data["as_of"],
        "faults": {k: v["label"] for k, v in FAULT_INFO.items()},
        "fault_info": FAULT_INFO,
        "fault_order": FAULT_ORDER,
        "conditions": CONDITIONS,
    }
