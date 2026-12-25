"""Run end-to-end scenarios: e2e <scenario>... [--seeds N] [--seed S]

Each scenario is a module in scenarios/ with a `run(world, args)` function. Every
scenario runs, even after a failure. The summary lists each result and the time it took.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
import time
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent / "scenarios"))

import e2e  # noqa: E402


def load(name: str):
    path = Path(__file__).parent / "scenarios" / f"{name.replace('-', '_')}.py"
    spec = importlib.util.spec_from_file_location(f"scenario_{name}", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("scenarios", nargs="+")
    parser.add_argument("--seeds", type=int, default=3, help="fuzz seed budget")
    parser.add_argument("--seed-base", type=int, default=1, help="first fuzz seed")
    parser.add_argument("--seed", type=str, default=None, help="replay one fuzz seed")
    parser.add_argument("--steps", type=int, default=14, help="fuzz operations per seed")
    args = parser.parse_args()
    e2e.RESULTS.mkdir(parents=True, exist_ok=True)
    summary = []
    for name in args.scenarios:
        module = load(name)
        world = e2e.World(name)
        started = time.monotonic()
        status, detail = "pass", ""
        e2e.log(f"=== {name}: {module.__doc__.strip().splitlines()[0] if module.__doc__ else ''}")
        try:
            world.setup()
            module.run(world, args)
            world.check_violations()
        except Exception as error:  # noqa: BLE001 - every scenario runs and is reported
            status, detail = "FAIL", f"{type(error).__name__}: {error}"
            traceback.print_exc()
        finally:
            try:
                world.teardown()
            except Exception:  # noqa: BLE001
                traceback.print_exc()
        elapsed = time.monotonic() - started
        entry = {"scenario": name, "status": status, "seconds": round(elapsed, 1),
                 "issue": getattr(module, "ISSUE", ""), "detail": detail[:600],
                 "slowest": sorted(world.ops, key=lambda op: -op["elapsed"])[:3]}
        summary.append(entry)
        (world.out / "result.json").write_text(json.dumps(entry, indent=2))
        e2e.log(f"=== {name}: {status} in {elapsed:.0f}s {detail[:300]}")
    (e2e.RESULTS / "summary.json").write_text(json.dumps(summary, indent=2))
    print("\nE2E SUMMARY")
    for entry in summary:
        print(f"  {entry['status']:4}  {entry['seconds']:6.0f}s  {entry['scenario']:32} "
              f"{entry['issue']:6} {entry['detail'][:160]}")
    print("E2E_SUMMARY_JSON " + json.dumps(summary))
    return 0 if all(entry["status"] == "pass" for entry in summary) else 1


if __name__ == "__main__":
    sys.exit(main())
