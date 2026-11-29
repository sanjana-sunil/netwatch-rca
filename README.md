# netwatch-rca
An intelligent network fault diagnosis system that uses real-time telemetry, anomaly detection, and probabilistic reasoning to identify network faults and rank their likely root causes.

# Features
1. Network Telemetry Collection: Monitor network performance metrics such as latency, packet loss, throughput, and interface statistics.
2. Automated Anomaly Detection: Identify abnormal network behavior using threshold-based rules and machine learning.
3. Fault Classification: Categorize network faults based on observed telemetry patterns.
4. Probabilistic Root Cause Analysis: Use a Bayesian Network to estimate the most likely causes of detected network anomalies.
5. Fault Injection and Validation: Simulate network failures and congestion in Mininet to evaluate diagnostic accuracy.
6. Visualized Diagnostics: Display network metrics, detected anomalies, and ranked root causes through a dashboard.

# Tech Stack
1. Ubuntu Linux — Project execution environment.
2. Mininet + Open vSwitch — Simulate network topologies and traffic.
3. Python — Implement telemetry processing, anomaly detection, and diagnosis logic.
4. iproute2 + ping + tcpdump — Collect network metrics and inspect traffic and packet loss.
5. scikit-learn — Build and evaluate an anomaly detection or fault classification model.
6. pgmpy — Implement Bayesian Networks for probabilistic root-cause analysis.
7. Flask + HTML/CSS/JavaScript — Build a lightweight dashboard to visualize telemetry, detected faults, and likely root causes.
8. Pandas + Matplotlib — Process telemetry data and plot performance trends.


# Dashboard and TCP diagnosis

This branch adds a web dashboard for the results and extends the diagnosis pipeline from idle-only to idle + TCP traffic. Nothing in the Mininet side (`main.py`, `topology/`, `telemetry/`, fault injection) was changed.

## Quick start

The dashboard only reads the CSV files, so it runs on any machine (Mac, Windows or Linux) without Mininet.

```bash
python3 -m venv .venv                      # Python 3.10+ (pgmpy 1.x needs it)
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m dashboard.app          # run from the project root
# open http://127.0.0.1:5000  (Ctrl+C in the terminal to stop)
```

To rebuild the analysis from the telemetry CSVs, run these from the project root, in order:

```bash
.venv/bin/python anomaly_detection/calculate_thresholds.py   # -> data/thresholds.csv
.venv/bin/python anomaly_detection/threshold_detector.py     # -> data/anomalies.csv
.venv/bin/python scripts/prepare_bn_dataset.py               # -> data/bn_dataset.csv
.venv/bin/python scripts/run_rca.py                          # -> data/rca_results.csv
.venv/bin/python scripts/train_bayesian_network.py           # -> data/bn_cv_predictions.csv
```

Refresh the dashboard afterwards. It reloads automatically whenever a CSV changes.

## What the dashboard shows

| Page | Contents |
|---|---|
| **Overview** | Pipeline summary (how many rows/sessions at each stage); a bar chart of diagnosis accuracy (network vs. rules) per traffic condition and a chart of sessions diagnosed vs. not analysed; a traffic filter (Idle / TCP / UDP); headline numbers (held-out accuracy, rule accuracy, faults detected, healthy readings falsely flagged, sessions diagnosed); a symptom "fingerprint" per fault; confusion matrices for the Bayesian Network and the rules side by side; how strongly each fault moves RTT, jitter, loss and reachability compared with healthy runs; what has not been analysed yet and data-quality notes. |
| **Sessions** | Every measured run (69), filterable by fault, traffic and diagnosis outcome, sortable, searchable by experiment ID. |
| **Session detail** | What was injected; what each method concluded (including the held-out prediction) and the evidence; the five symptoms; a topology drawing; a heatmap of all 12 host pairs against healthy runs; a dot chart of every individual reading against its anomaly threshold (RTT / jitter / loss); a bar chart and table of the flagged readings. |
| **How it works** | The pipeline step by step, the two diagnosis methods, the comparison of threshold methods, and the current limitations. |

Design choices worth knowing:
- No per-session time-series charts: each session only has 1–4 measurement rounds (every round pings all 12 host pairs), so per-session medians are shown instead.
- Fault impact is measured on the 8 host pairs that cross the Switch1–Switch2 link, because every fault targets that link.
- The traffic panel uses `tx_throughput_mbps` on `Switch1-eth3`. The iperf3 `throughput_mbps` rows are per flow in the baselines but per port in `experiments.csv`, so they are not comparable.
- No chart library or external assets; charts are hand-written SVG. The fault colours were checked for colour-blind separation in both light and dark mode.

### Dashboard files

| File | Purpose |
|---|---|
| `dashboard/data.py` | Reads every CSV and computes all numbers shown. Reuses `normalize_fault()` from `scripts/prepare_bn_dataset.py`. Read-only: never writes files. |
| `dashboard/app.py` | Flask routes: `/api/meta`, `/api/overview?condition=`, `/api/sessions`, `/api/session/<id>`, `/api/methods`. |
| `dashboard/templates/index.html` | Page shell. |
| `dashboard/static/app.js` | Views, routing and charts (plain JavaScript). |
| `dashboard/static/style.css` | Styles, light and dark theme. |

## Changes to the pipeline

### 1. TCP traffic is now diagnosed
The detection scripts were limited to idle traffic. They now also use the healthy TCP baseline (`data/loaded_baseline.csv`):

| File | Change |
|---|---|
| `anomaly_detection/calculate_thresholds.py` | `BASELINE_FILES` now includes `"tcp": "data/loaded_baseline.csv"`. Thresholds: 38 idle + 38 TCP. |
| `anomaly_detection/threshold_detector.py` | `SUPPORTED_CONDITIONS = {"idle", "tcp"}`. |
| `scripts/prepare_bn_dataset.py` | TCP baseline added to `BASELINE_FILES`; new `SUPPORTED_CONDITIONS`; thresholds and fault sessions are loaded for every supported condition instead of only `"idle"`. |

UDP is still excluded, because no healthy UDP baseline (`data/udp_baseline.csv`) has been collected. Once it exists, add it to `BASELINE_FILES` in the first and third scripts and to `SUPPORTED_CONDITIONS` in the second.

### 2. Cross-validation results are saved
`scripts/train_bayesian_network.py` already ran 5-fold cross-validation but only printed the result. It now also writes every held-out prediction to `data/bn_cv_predictions.csv` (`experiment_id, traffic_condition, fold, actual_fault, predicted_fault, confidence`). The dashboard uses this as its headline accuracy, because `run_rca.py` scores the network on the same sessions it was trained on.

### 3. Other changes
- `requirements.txt`: added `Flask>=3.0`.
- `data/archive/before_tcp_rca/`: copies of `thresholds.csv`, `anomalies.csv`, `bn_dataset.csv` and `rca_results.csv` as they were before these changes.

## Results after the changes

| | Before | After |
|---|---|---|
| Thresholds | 38 (idle) | 76 (idle + TCP) |
| Flagged readings (`anomalies.csv`) | 553 | 1068 |
| Sessions in `bn_dataset.csv` | 30 | 57 (30 idle + 27 TCP) |
| Bayesian Network, held-out (5-fold CV) | not saved | 57 / 57 correct |
| Rule-based diagnosis | 30 / 30 | 55 / 57 correct |

- **Idle results are unchanged.** Idle thresholds, symptoms and diagnoses are byte-for-byte identical to before. The original `anomalies.csv` was also missing the three newest idle sessions (22 Nov); re-running detection added them.
- **First disagreement between the two methods.** On two healthy TCP runs (`20261121_110614_ef7174`, `20261121_120329_23d588`) jitter is slightly above its threshold. The rules stop at the first matching symptom and answer "high latency"; the Bayesian Network weighs all five symptoms and correctly answers "healthy".
- **Not diagnosed:** 12 sessions. These are 5 UDP fault runs (no UDP baseline), 6 bandwidth-limitation runs (not one of the faults the network models), and 1 interrupted idle run (`prepare_bn_dataset.py` only uses completed runs).

## Known limitations
- Every confidence, in-sample and held-out, is 1.00. With about 11 sessions per fault the symptom patterns never overlap, so the model has not yet been tested on ambiguous runs.
- Bandwidth limitation barely shows up in the data: the healthy TCP flow crossing the switches uses about 1.5 Mbit/s, already below the 5 Mbit/s cap.
- `logs/experiments_log.csv` lists 48 older runs whose telemetry is no longer in `experiments.csv`; they are ignored.
