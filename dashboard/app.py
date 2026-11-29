"""NetWatch-RCA dashboard.

A read-only web view over the CSV files produced by the experiment pipeline.

Run from the project root:

    python -m dashboard.app          # then open http://127.0.0.1:5000

The pipeline (main.py and the scripts) is unchanged. Re-run any analysis
script and refresh the browser: the data is reloaded whenever a CSV changes.
"""

import os

from flask import Flask, abort, jsonify, render_template, request

try:
    from . import data as store_data
except ImportError:  # allows `python dashboard/app.py`
    import data as store_data

app = Flask(__name__)
store = store_data.Store()


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/meta")
def api_meta():
    return jsonify(store_data.meta(store.get()))


@app.route("/api/overview")
def api_overview():
    condition = request.args.get("condition", "idle")
    if condition not in store_data.CONDITIONS:
        abort(400, "condition must be idle, tcp or udp")
    return jsonify(store_data.overview(store.get(), condition))


@app.route("/api/sessions")
def api_sessions():
    return jsonify(store_data.session_list(store.get()))


@app.route("/api/session/<experiment_id>")
def api_session(experiment_id):
    detail = store_data.session_detail(store.get(), experiment_id)
    if detail is None:
        abort(404)
    return jsonify(detail)


@app.route("/api/methods")
def api_methods():
    return jsonify(store_data.methods(store.get()))


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    app.run(host="127.0.0.1", port=port, debug=os.environ.get("FLASK_DEBUG") == "1")
