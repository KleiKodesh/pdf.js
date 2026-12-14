#!/usr/bin/env python3
"""Runs compare.py for every job of the jobs file; exits non-zero when any
job fails (every job is still compared and printed).

Usage: run_compare.py TEST_DIR JOBS.json
"""

import json
import os
import subprocess
import sys

here = os.path.dirname(os.path.abspath(__file__))
test_dir, jobs_path = sys.argv[1], sys.argv[2]
with open(jobs_path) as f:
    jobs = json.load(f)
failed = []
for job in jobs:
    print(f"\n=== {job['name']}: {job['pdf']} page {job['page'] + 1}, scale {job['scale']}, "
          f"dpr {job.get('dpr', 1)}, rotation {job.get('rotation', 0)}, "
          f"intent {job.get('intent', 'display')}", flush=True)
    r = subprocess.run([
        sys.executable, os.path.join(here, "compare.py"),
        os.path.join(test_dir, f"{job['name']}.pdfjs.png"),
        os.path.join(test_dir, f"{job['name']}.pdfium.png"),
        os.path.join(test_dir, job["boxes"]),
        str(job["page"]),
        str(job["scale"] * job.get("dpr", 1)),
        str(job.get("rotation", 0)),
        str(job.get("tol", 1)),
    ])
    if r.returncode:
        failed.append(job["name"])
print(f"\n{len(jobs) - len(failed)} of {len(jobs)} jobs match" + (f"; failed: {', '.join(failed)}" if failed else ""))
sys.exit(1 if failed else 0)
