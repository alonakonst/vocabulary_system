"""Per-user usage-tracking report, one CSV row per user, lifetime totals.

Columns:
  - account_created_at  -- when the account was created (approximated for
    accounts that predate this tracking; see the created_at migration in
    server.py's init_database())
  - last_used_at        -- most recent activity (Visit.last_seen_at)
  - app_opens_total     -- number of app-usage sessions (Visit rows); a new
    one starts each time activity resumes after the 30-minute idle gap
  - distinct_days_used  -- distinct calendar days with any activity
  - total_time_spent_min -- summed duration across all visits (a visit ends
    after 30 minutes of inactivity; see Visit / _track_visit in server.py)
  - vocab_added_total / vocab_added_from_suggestions
  - collections_added
  - goals_edited        -- goal commitments where the target differs from
    the recommended target shown at commit time
  - sessions_opened / sessions_completed

Usage:
  python scripts/usage_report.py
      Writes a fresh usage_report_YYYYMMDD_HHMMSS.csv in the project root.
  python scripts/usage_report.py -o usage_report.csv
  python scripts/usage_report.py --stdout
"""
import argparse
import csv
import sys
from datetime import datetime
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]

if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from dotenv import load_dotenv

env_path = PROJECT_ROOT / ".env"
if env_path.exists():
    load_dotenv(env_path)
else:
    load_dotenv()

import server  # noqa: E402  (side effect: runs init_database(), applying any pending schema migrations)

from source.database import database  # noqa: E402
from source.dictionary_entry import DictionaryEntry  # noqa: E402
from source.goal_commitment import GoalCommitment  # noqa: E402
from source.practice_session import PracticeSession  # noqa: E402
from source.user import User  # noqa: E402
from source.visit import Visit  # noqa: E402
from source.word_collection import WordCollection  # noqa: E402

FIELDNAMES = [
    "user_id",
    "username",
    "account_created_at",
    "last_used_at",
    "app_opens_total",
    "distinct_days_used",
    "total_time_spent_min",
    "vocab_added_total",
    "vocab_added_from_suggestions",
    "collections_added",
    "goals_edited",
    "sessions_opened",
    "sessions_completed",
]


def _row_for_user(user) -> dict:
    visit_rows = list(Visit.select().where(Visit.user == user))
    app_opens_total = len(visit_rows)
    distinct_days_used = len({row.started_at.date() for row in visit_rows})
    visit_durations = [(row.last_seen_at - row.started_at).total_seconds() for row in visit_rows]
    total_time_spent_min = round(sum(visit_durations) / 60, 1) if visit_durations else 0.0
    last_used_at = max((row.last_seen_at for row in visit_rows), default=None)

    entries = DictionaryEntry.select().where(DictionaryEntry.user == user)
    vocab_added_total = entries.count()
    vocab_added_from_suggestions = entries.where(DictionaryEntry.is_external_input == False).count()

    collections_added = WordCollection.select().where(WordCollection.user == user).count()

    goals_edited = sum(
        1
        for g in GoalCommitment.select().where(GoalCommitment.user == user)
        if g.recommended_target is not None and g.target != g.recommended_target
    )

    sessions_opened = PracticeSession.select().where(PracticeSession.user == user).count()
    sessions_completed = (
        PracticeSession.select()
        .where((PracticeSession.user == user) & (PracticeSession.completed == True))
        .count()
    )

    return {
        "user_id": user.id,
        "username": user.username,
        "account_created_at": user.created_at.isoformat() if user.created_at else "",
        "last_used_at": last_used_at.isoformat() if last_used_at else "",
        "app_opens_total": app_opens_total,
        "distinct_days_used": distinct_days_used,
        "total_time_spent_min": total_time_spent_min,
        "vocab_added_total": vocab_added_total,
        "vocab_added_from_suggestions": vocab_added_from_suggestions,
        "collections_added": collections_added,
        "goals_edited": goals_edited,
        "sessions_opened": sessions_opened,
        "sessions_completed": sessions_completed,
    }


def build_report() -> list[dict]:
    if database.is_closed():
        database.connect()
    return [_row_for_user(user) for user in User.select().order_by(User.id)]


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Export a per-user usage-tracking report as CSV (one row per user, lifetime totals)."
    )
    parser.add_argument(
        "-o", "--output", type=Path,
        help="Output CSV file path. Defaults to a fresh timestamped file "
             "(usage_report_YYYYMMDD_HHMMSS.csv) in the project root so each run "
             "produces its own snapshot instead of overwriting the last one.",
    )
    parser.add_argument(
        "--stdout", action="store_true",
        help="Print CSV to stdout instead of writing a file.",
    )
    args = parser.parse_args()

    rows = build_report()

    if args.stdout:
        writer = csv.DictWriter(sys.stdout, fieldnames=FIELDNAMES)
        writer.writeheader()
        writer.writerows(rows)
        return 0

    output_path = args.output or PROJECT_ROOT / f"usage_report_{datetime.now():%Y%m%d_%H%M%S}.csv"
    with output_path.open("w", newline="", encoding="utf-8") as output:
        writer = csv.DictWriter(output, fieldnames=FIELDNAMES)
        writer.writeheader()
        writer.writerows(rows)

    print(f"Wrote {len(rows)} row(s) to {output_path}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
