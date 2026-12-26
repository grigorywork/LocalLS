import argparse
import datetime
import json
import pathlib
import subprocess
import sys
import time

parser = argparse.ArgumentParser()
parser.add_argument("target", choices=("windows", "linux"))
parser.add_argument("name")
parser.add_argument("asar", type=pathlib.Path)
parser.add_argument("log", type=pathlib.Path)
parser.add_argument("--seconds", type=int, default=7200)
args = parser.parse_args()
root = pathlib.Path(__file__).resolve().parents[2]
project = root / ("desktop" if args.target == "windows" else "linux")
args.log.mkdir(parents=True, exist_ok=True)
progress = args.log / f"{args.name}.jsonl"


def record(**values):
    event = {"utc": datetime.datetime.now(datetime.timezone.utc).isoformat(), **values}
    line = json.dumps(event)
    print(line, flush=True)
    with progress.open("a", encoding="utf-8") as file:
        print(line, file=file)


def check(name, command, folder):
    logfile = args.log / f"{args.name}-{name}.txt"
    with logfile.open("wb") as file:
        try:
            subprocess.run(command, cwd=folder, stdout=file, stderr=subprocess.STDOUT,
                           check=True, timeout=290)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            print(logfile.read_text(encoding="utf-8", errors="replace")[-14000:], flush=True)
            raise error
    if name.startswith("transfer"):
        print(logfile.read_text(encoding="utf-8").strip(), flush=True)


start = time.monotonic()
record(event="start", name=args.name, target_seconds=args.seconds)
round_number = 0
try:
    while True:
        round_start = time.monotonic()
        round_number += 1
        check(f"transfer-{round_number:03}", [
            "node", str(root / ".github/desktop-audit/transfer.cjs"),
            project.name, str(args.asar.resolve()), str(round_number),
        ], project)
        if round_number == 1 or round_number % 4 == 0:
            check(f"regressions-{round_number:03}", [
                "node", "--test",
                "tests/cancel-upload-commit.test.cjs", "tests/connect-generation.test.cjs",
                "tests/file-batch.test.cjs", "tests/integration.test.cjs",
            ], project)
        elapsed = time.monotonic() - start
        record(event="round", completed=round_number, elapsed_seconds=round(elapsed, 2))
        if elapsed >= args.seconds:
            break
        pause = min(max(0, round_start + 240 - time.monotonic()),
                    max(0, start + args.seconds - time.monotonic()))
        time.sleep(pause)
except Exception as error:
    record(event="failed", round=round_number, elapsed_seconds=round(time.monotonic() - start, 2),
           error=str(error))
    sys.exit(1)
record(event="passed", completed=round_number, elapsed_seconds=round(time.monotonic() - start, 2))
