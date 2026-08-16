"""Flask app serving the language learning experience with auth, dictionary CRUD, practice, and progress tracking."""
from functools import wraps

import os
import random
import json
import re
from collections import Counter
from datetime import UTC, datetime, timedelta

from dotenv import load_dotenv
from flask import Flask, render_template, request, jsonify, session, g, make_response, send_from_directory
from peewee import JOIN, fn
from werkzeug.security import check_password_hash, generate_password_hash
from google.cloud import texttospeech

load_dotenv()

from source import DailyExerciseTotal, DictionaryEntry, ExerciseLog, GoalCommitment, LoginEvent, PracticeSession, User, Visit, WordCollection, database, llm_actions

app = Flask(__name__)
app.secret_key = os.environ.get("FLASK_SECRET_KEY", "dev-secret-key")

app.config["SESSION_PERMANENT"] = True
app.config["PERMANENT_SESSION_LIFETIME"] = timedelta(days=365)

tts_client = None

#test comment
def _get_tts_client():
    global tts_client
    if tts_client is None:
        tts_client = texttospeech.TextToSpeechClient()
    return tts_client


def _get_or_create_default_collection(user):
    coll = WordCollection.get_or_none(
        (WordCollection.user == user) & (WordCollection.name == "Unsorted")
    )
    if coll is None:
        coll = WordCollection.create(user=user, name="Unsorted")
    return coll


def _session_logs_are_clean(logs: list) -> bool:
    """Given an entry's exercise logs (ExerciseLog rows with .session_key/.attempt_score,
    any order), determine mastery from only the *most recent session appearance*: find the
    latest log, gather every log sharing its session_key (or just that single log if it has
    no session_key, e.g. legacy/standalone practice), and require all of them correct.
    Mastery is re-earnable: an error in an earlier session doesn't count once a later,
    clean session happens."""
    if not logs:
        return False
    latest = max(logs, key=lambda log: log.created_at)
    if latest.session_key is None:
        session_logs = [latest]
    else:
        session_logs = [log for log in logs if log.session_key == latest.session_key]
    return all(log.attempt_score == 1 for log in session_logs)


def _get_mastered_entry_ids(user) -> set:
    """A word is mastered if its most recent practice-session appearance had no errors."""
    by_entry = {}
    for log in ExerciseLog.select(
        ExerciseLog.entry, ExerciseLog.session_key, ExerciseLog.attempt_score, ExerciseLog.created_at
    ).where((ExerciseLog.user == user) & ExerciseLog.entry.is_null(False)):
        by_entry.setdefault(log.entry_id, []).append(log)

    return {
        entry_id for entry_id, logs in by_entry.items() if _session_logs_are_clean(logs)
    }


def _is_entry_mastered(entry_id) -> bool:
    logs = list(
        ExerciseLog.select(ExerciseLog.session_key, ExerciseLog.attempt_score, ExerciseLog.created_at)
        .where(ExerciseLog.entry == entry_id)
    )
    return _session_logs_are_clean(logs)


def _update_entry_progress_fields(entry: DictionaryEntry, now: datetime) -> None:
    """Maintain first_attempted_at and mastered_at given a just-logged attempt on `entry`.

    first_attempted_at: set once, on the entry's very first ExerciseLog ever (any score).
    mastered_at: re-earnable, based on _is_entry_mastered (the entry's most recent session
    appearance) rather than all-time history — set when that becomes true, cleared when it
    becomes false again.
    """
    changed = False

    if entry.first_attempted_at is None:
        entry.first_attempted_at = now
        changed = True

    mastered_now = _is_entry_mastered(entry.id)
    if mastered_now and entry.mastered_at is None:
        entry.mastered_at = now
        changed = True
    elif not mastered_now and entry.mastered_at is not None:
        entry.mastered_at = None
        changed = True

    if mastered_now and not entry.ever_mastered:
        entry.ever_mastered = True
        entry.first_mastered_at = now
        changed = True

    if changed:
        entry.save()


def _completed_collection_ids_in_window(user, start: datetime, end: datetime) -> set:
    """A collection completes the moment its last never-attempted word gets its first
    attempt (correctness irrelevant). Returns collection ids whose completion moment
    falls in [start, end)."""
    rows = (
        DictionaryEntry
        .select(
            DictionaryEntry.collection,
            fn.COUNT(DictionaryEntry.id).alias("total"),
            fn.COUNT(DictionaryEntry.first_attempted_at).alias("attempted"),
            fn.MAX(DictionaryEntry.first_attempted_at).alias("completed_at"),
        )
        .where((DictionaryEntry.user == user) & DictionaryEntry.collection.is_null(False))
        .group_by(DictionaryEntry.collection)
    )
    completed = set()
    for row in rows.dicts():
        if row["total"] > 0 and row["total"] == row["attempted"] and row["completed_at"] is not None:
            if start <= row["completed_at"] < end:
                completed.add(row["collection"])
    return completed


def _select_session_words(user, collection: WordCollection, count: int = 6) -> list:
    """Pick words for a new practice session by re-checking every word at draw time.

    Every word in the collection is a candidate. A word is included if it has never been
    practised, or if the last practice session it appeared in contained an error; a word
    whose latest session was error-free is dropped from this draw. Nothing is permanently
    retired — the check re-reads ExerciseLog on every call, so a dropped word becomes a
    candidate again the moment a later session goes wrong on it.

    "Latest session was error-free" is the same test that marks a word mastered
    (_session_logs_are_clean), so a session draws exactly from the words that are not
    currently mastered, and the selector agrees with the mastery counts shown in the UI.
    Note the unit is a whole session appearance, not a single exercise: a word answered
    correctly on its multiple-choice item but missed on its cloze item still counts as an
    error, and a word corrected during the end-of-session retry round keeps the error too.

    If fewer than `count` words qualify, the remainder is topped up from the dropped
    (currently mastered) words, so a session is always full when the collection allows it.
    """
    entries = list(
        DictionaryEntry.select().where(
            (DictionaryEntry.user == user) & (DictionaryEntry.collection == collection)
        )
    )
    if len(entries) <= count:
        random.shuffle(entries)
        return entries

    entry_ids = [e.id for e in entries]

    logs_by_entry = {}
    for log in ExerciseLog.select(
        ExerciseLog.entry,
        ExerciseLog.session_key,
        ExerciseLog.attempt_score,
        ExerciseLog.created_at,
    ).where(
        (ExerciseLog.user == user) & (ExerciseLog.entry.in_(entry_ids))
    ):
        logs_by_entry.setdefault(log.entry_id, []).append(log)

    candidates = []
    dropped = []
    for entry in entries:
        # No logs at all -> never practised -> always a candidate, since
        # _session_logs_are_clean([]) is False.
        if _session_logs_are_clean(logs_by_entry.get(entry.id) or []):
            dropped.append(entry)
        else:
            candidates.append(entry)

    random.shuffle(candidates)
    random.shuffle(dropped)

    selected = candidates[:count]
    if len(selected) < count:
        selected += dropped[: count - len(selected)]
    return selected


GOAL_TYPES = ["add_words", "practice_words", "master_words", "complete_sessions"]

GOAL_LABELS = {
    "add_words": "Add {n} new word{s}",
    "master_words": "Master {n} word{s}",
    "complete_collections": "Complete {n} collection{s}",
    "practice_words": "Practice {n} word{s}",
    "practice_collections": "Practice {n} word collection{s}",
    "complete_sessions": "Complete {n} practice session{s}",
}

# Plain, target-independent names for the goal types (used in summary/strength labels).
GOAL_TYPE_NAMES = {
    "add_words": "Adding words",
    "master_words": "Mastering words",
    "complete_collections": "Completing collections",
    "practice_words": "Practicing words",
    "practice_collections": "Practicing collections",
    "complete_sessions": "Completing sessions",
}

DEFAULT_TARGETS = {
    "add_words": 10,
    "practice_words": 30,
    "master_words": 10,
    "complete_sessions": 15,
}

# Preselected for a brand-new user with zero history -- all 4 goal types are on by default.
DEFAULT_PRESELECTED_TYPES = {"add_words", "practice_words", "master_words", "complete_sessions"}


def _goal_label(goal_type: str, target: int) -> str:
    template = GOAL_LABELS.get(goal_type, "Goal: {n}")
    return template.format(n=target, s="" if target == 1 else "s")


def _recommended_target(goal_type: str, last_finalized) -> int:
    if last_finalized is None or last_finalized.final_result is None:
        return DEFAULT_TARGETS.get(goal_type, 5)
    target, result = last_finalized.target, last_finalized.final_result
    if result >= target:
        return target + 5
    return target


def _recommended_target_for_user(user, goal_type: str) -> int:
    last_finalized = (
        GoalCommitment.select()
        .where(
            (GoalCommitment.user == user)
            & (GoalCommitment.goal_type == goal_type)
            & (GoalCommitment.finalized == True)
        )
        .order_by(GoalCommitment.week_start.desc())
        .first()
    )
    return _recommended_target(goal_type, last_finalized)


def _build_setup_catalog(user) -> list:
    last_week_start = (
        GoalCommitment.select(fn.MAX(GoalCommitment.week_start))
        .where((GoalCommitment.user == user) & (GoalCommitment.finalized == True))
        .scalar()
    )
    last_week_types = set()
    if last_week_start:
        last_week_types = {
            r.goal_type for r in GoalCommitment.select(GoalCommitment.goal_type).where(
                (GoalCommitment.user == user)
                & (GoalCommitment.finalized == True)
                & (GoalCommitment.week_start == last_week_start)
            )
        }

    catalog = []
    for goal_type in GOAL_TYPES:
        recommended_target = _recommended_target_for_user(user, goal_type)
        preselected = (goal_type in last_week_types) if last_week_types else (goal_type in DEFAULT_PRESELECTED_TYPES)
        catalog.append({
            "goal_type": goal_type,
            "label": _goal_label(goal_type, recommended_target),
            "recommended_target": recommended_target,
            "preselected": preselected,
        })
    return catalog


def init_database():
    if database.is_closed():
        database.connect()
    database.create_tables([User], safe=True)
    database.create_tables([WordCollection], safe=True)

    user_table = User._meta.table_name
    if database.table_exists(user_table):
        existing_user_columns = {column.name for column in database.get_columns(user_table)}
        if "lifetime_sessions_completed" not in existing_user_columns:
            try:
                database.execute_sql(
                    f'ALTER TABLE "{user_table}" ADD COLUMN "lifetime_sessions_completed" INTEGER NOT NULL DEFAULT 0'
                )
                # Backfill: seed with each user's current session count so existing accounts aren't shown 0.
                sessions_table = PracticeSession._meta.table_name
                database.execute_sql(
                    f'UPDATE "{user_table}" SET "lifetime_sessions_completed" = ('
                    f'SELECT COUNT(*) FROM "{sessions_table}" WHERE "{sessions_table}"."user_id" = "{user_table}"."id"'
                    f')'
                )
            except Exception:
                app.logger.exception("Unable to add lifetime_sessions_completed column automatically.")

    table_name = DictionaryEntry._meta.table_name
    if database.table_exists(table_name):
        existing_columns = {column.name for column in database.get_columns(table_name)}
        if "user_id" not in existing_columns:
            database.drop_tables([DictionaryEntry], safe=True)
        if "is_external_input" not in existing_columns:
            try:
                if database.__class__.__name__ == "SqliteDatabase":
                    database.execute_sql(
                        f'ALTER TABLE "{table_name}" ADD COLUMN "is_external_input" INTEGER NOT NULL DEFAULT 1'
                    )
                else:
                    database.execute_sql(
                        f'ALTER TABLE "{table_name}" ADD COLUMN "is_external_input" BOOLEAN NOT NULL DEFAULT TRUE'
                    )
            except Exception:
                app.logger.exception("Unable to add is_external_input column automatically.")
        if "created_at" not in existing_columns:
            try:
                if database.__class__.__name__ == "SqliteDatabase":
                    database.execute_sql(
                        f'ALTER TABLE "{table_name}" ADD COLUMN "created_at" TIMESTAMP'
                    )
                    database.execute_sql(
                        f'UPDATE "{table_name}" SET "created_at" = CURRENT_TIMESTAMP WHERE "created_at" IS NULL'
                    )
                else:
                    database.execute_sql(
                        f'ALTER TABLE "{table_name}" ADD COLUMN "created_at" TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
                    )
            except Exception:
                app.logger.exception("Unable to add created_at column automatically.")
        if "last_seen_at" not in existing_columns:
            try:
                if database.__class__.__name__ == "SqliteDatabase":
                    database.execute_sql(
                        f'ALTER TABLE "{table_name}" ADD COLUMN "last_seen_at" TIMESTAMP'
                    )
                else:
                    database.execute_sql(
                        f'ALTER TABLE "{table_name}" ADD COLUMN "last_seen_at" TIMESTAMP'
                    )
            except Exception:
                app.logger.exception("Unable to add last_seen_at column automatically.")
        if "mastered_at" not in existing_columns:
            try:
                database.execute_sql(f'ALTER TABLE "{table_name}" ADD COLUMN "mastered_at" TIMESTAMP')
            except Exception:
                app.logger.exception("Unable to add mastered_at column automatically.")
        if "first_attempted_at" not in existing_columns:
            try:
                database.execute_sql(f'ALTER TABLE "{table_name}" ADD COLUMN "first_attempted_at" TIMESTAMP')
            except Exception:
                app.logger.exception("Unable to add first_attempted_at column automatically.")
        if "ever_mastered" not in existing_columns:
            try:
                is_sqlite = database.__class__.__name__ == "SqliteDatabase"
                if is_sqlite:
                    database.execute_sql(
                        f'ALTER TABLE "{table_name}" ADD COLUMN "ever_mastered" INTEGER NOT NULL DEFAULT 0'
                    )
                else:
                    database.execute_sql(
                        f'ALTER TABLE "{table_name}" ADD COLUMN "ever_mastered" BOOLEAN NOT NULL DEFAULT FALSE'
                    )
                # Backfill: any word currently mastered has, by definition, been mastered at least once.
                database.execute_sql(
                    f'UPDATE "{table_name}" SET "ever_mastered" = {"1" if is_sqlite else "TRUE"}'
                    f' WHERE "mastered_at" IS NOT NULL'
                )
            except Exception:
                app.logger.exception("Unable to add ever_mastered column automatically.")
        if "first_mastered_at" not in existing_columns:
            try:
                database.execute_sql(f'ALTER TABLE "{table_name}" ADD COLUMN "first_mastered_at" TIMESTAMP')
                # Backfill: approximate with the current mastered_at for words already mastered.
                database.execute_sql(
                    f'UPDATE "{table_name}" SET "first_mastered_at" = "mastered_at" WHERE "mastered_at" IS NOT NULL'
                )
            except Exception:
                app.logger.exception("Unable to add first_mastered_at column automatically.")
        if "probability_score" not in existing_columns:
            try:
                if database.__class__.__name__ == "SqliteDatabase":
                    database.execute_sql(
                        f'ALTER TABLE "{table_name}" ADD COLUMN "probability_score" REAL NOT NULL DEFAULT 0.8'
                    )
                else:
                    database.execute_sql(
                        f'ALTER TABLE "{table_name}" ADD COLUMN "probability_score" DOUBLE PRECISION NOT NULL DEFAULT 0.8'
                    )
            except Exception:
                app.logger.exception("Unable to add probability_score column automatically.")
        if "collection_id" not in existing_columns:
            try:
                database.execute_sql(
                    f'ALTER TABLE "{table_name}" ADD COLUMN "collection_id" INTEGER'
                )
                # Migrate: assign all existing entries to each user's Unsorted collection.
                is_sqlite = database.__class__.__name__ == "SqliteDatabase"
                placeholder = "?" if is_sqlite else "%s"
                for user in User.select():
                    has_entries = DictionaryEntry.select().where(DictionaryEntry.user == user).exists()
                    if has_entries:
                        default_coll = _get_or_create_default_collection(user)
                        database.execute_sql(
                            f'UPDATE "{table_name}" SET "collection_id" = {placeholder}'
                            f' WHERE "user_id" = {placeholder} AND "collection_id" IS NULL',
                            (default_coll.id, user.id),
                        )
            except Exception:
                app.logger.exception("Unable to add collection_id column automatically.")

    database.create_tables([DictionaryEntry], safe=True)
    database.create_tables([DailyExerciseTotal], safe=True)
    database.create_tables([ExerciseLog], safe=True)

    practice_session_table = PracticeSession._meta.table_name
    if database.table_exists(practice_session_table):
        existing_columns = {column.name for column in database.get_columns(practice_session_table)}
        is_sqlite = database.__class__.__name__ == "SqliteDatabase"
        if "session_key" not in existing_columns:
            try:
                database.execute_sql(
                    f'ALTER TABLE "{practice_session_table}" ADD COLUMN "session_key" VARCHAR(255)'
                )
            except Exception:
                app.logger.exception("Unable to add session_key column automatically.")
        if "started_at" not in existing_columns:
            try:
                database.execute_sql(f'ALTER TABLE "{practice_session_table}" ADD COLUMN "started_at" TIMESTAMP')
                # Backfill: approximate with the completion timestamp for pre-existing rows.
                database.execute_sql(
                    f'UPDATE "{practice_session_table}" SET "started_at" = "created_at" WHERE "started_at" IS NULL'
                )
            except Exception:
                app.logger.exception("Unable to add started_at column automatically.")
        if "completed" not in existing_columns:
            try:
                if is_sqlite:
                    database.execute_sql(
                        f'ALTER TABLE "{practice_session_table}" ADD COLUMN "completed" INTEGER NOT NULL DEFAULT 1'
                    )
                else:
                    database.execute_sql(
                        f'ALTER TABLE "{practice_session_table}" ADD COLUMN "completed" BOOLEAN NOT NULL DEFAULT TRUE'
                    )
            except Exception:
                app.logger.exception("Unable to add completed column automatically.")
        if "duration_seconds" not in existing_columns:
            try:
                database.execute_sql(
                    f'ALTER TABLE "{practice_session_table}" ADD COLUMN "duration_seconds" INTEGER'
                )
            except Exception:
                app.logger.exception("Unable to add duration_seconds column automatically.")
    database.create_tables([PracticeSession], safe=True)

    if database.table_exists("weeklygoal"):
        try:
            database.execute_sql('DROP TABLE "weeklygoal"')
        except Exception:
            app.logger.exception("Unable to drop legacy weeklygoal table.")

    goal_commitment_table = GoalCommitment._meta.table_name
    if database.table_exists(goal_commitment_table):
        existing_columns = {column.name for column in database.get_columns(goal_commitment_table)}
        if "recommended_target" not in existing_columns:
            try:
                database.execute_sql(
                    f'ALTER TABLE "{goal_commitment_table}" ADD COLUMN "recommended_target" INTEGER'
                )
            except Exception:
                app.logger.exception("Unable to add recommended_target column automatically.")
    database.create_tables([GoalCommitment], safe=True)
    database.create_tables([LoginEvent], safe=True)
    database.create_tables([Visit], safe=True)

    if "created_at" not in existing_user_columns:
        try:
            database.execute_sql(f'ALTER TABLE "{user_table}" ADD COLUMN "created_at" TIMESTAMP')
            # Backfill: true registration date was never recorded before now, so
            # approximate with each user's earliest known activity across every
            # tracked table, falling back to "now" for a user with no activity at all.
            now = datetime.utcnow()
            for user in User.select():
                candidates = [
                    DictionaryEntry.select(fn.MIN(DictionaryEntry.created_at))
                    .where(DictionaryEntry.user == user).scalar(),
                    PracticeSession.select(fn.MIN(PracticeSession.started_at))
                    .where(PracticeSession.user == user).scalar(),
                    GoalCommitment.select(fn.MIN(GoalCommitment.committed_at))
                    .where(GoalCommitment.user == user).scalar(),
                    LoginEvent.select(fn.MIN(LoginEvent.created_at))
                    .where(LoginEvent.user == user).scalar(),
                ]
                candidates = [c for c in candidates if c is not None]
                User.update(created_at=min(candidates) if candidates else now).where(
                    User.id == user.id
                ).execute()
        except Exception:
            app.logger.exception("Unable to add created_at column automatically.")

    try:
        DictionaryEntry.update(probability_score=0.8).where(
            (DictionaryEntry.probability_score.is_null(True))
            | (DictionaryEntry.probability_score <= 0)
        ).execute()
    except Exception:
        app.logger.exception("Unable to normalize probability_score defaults.")

    # Idempotent: every user with entries gets an Unsorted collection,
    # and any entry missing a collection is assigned to it.
    try:
        for user in User.select():
            if DictionaryEntry.select().where(DictionaryEntry.user == user).exists():
                default_coll = _get_or_create_default_collection(user)
                (DictionaryEntry
                 .update(collection=default_coll)
                 .where(
                     (DictionaryEntry.user == user)
                     & (DictionaryEntry.collection.is_null(True))
                 )
                 .execute())
    except Exception:
        app.logger.exception("Unable to backfill Unsorted collections.")

    log_table_name = ExerciseLog._meta.table_name
    if database.table_exists(log_table_name):
        existing_columns = {column.name for column in database.get_columns(log_table_name)}
        if "attempt_score" not in existing_columns:
            try:
                if database.__class__.__name__ == "SqliteDatabase":
                    database.execute_sql(
                        f'ALTER TABLE "{log_table_name}" ADD COLUMN "attempt_score" INTEGER NOT NULL DEFAULT 1'
                    )
                else:
                    database.execute_sql(
                        f'ALTER TABLE "{log_table_name}" ADD COLUMN "attempt_score" INTEGER NOT NULL DEFAULT 1'
                    )
            except Exception:
                app.logger.exception("Unable to add attempt_score column automatically.")
        if "entry_id" not in existing_columns:
            try:
                if database.__class__.__name__ == "SqliteDatabase":
                    database.execute_sql(
                        f'ALTER TABLE "{log_table_name}" ADD COLUMN "entry_id" INTEGER'
                    )
                else:
                    database.execute_sql(
                        f'ALTER TABLE "{log_table_name}" ADD COLUMN "entry_id" INTEGER'
                    )
            except Exception:
                app.logger.exception("Unable to add entry_id column automatically.")
        if "session_key" not in existing_columns:
            try:
                database.execute_sql(f'ALTER TABLE "{log_table_name}" ADD COLUMN "session_key" VARCHAR(255)')
            except Exception:
                app.logger.exception("Unable to add session_key column automatically.")


@app.teardown_appcontext
def close_database(_exc):
    if not database.is_closed():
        database.close()

init_database()


def _load_example_from_notes(entry: DictionaryEntry):
    examples = _load_examples_from_notes(entry.notes)
    return examples[0] if examples else None


def _to_iso_date(value):
    if not value:
        return ""
    try:
        if hasattr(value, "date"):
            return value.date().isoformat()
        return value.isoformat()
    except Exception:
        return str(value)


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _week_bounds() -> tuple[datetime, datetime]:
    # created_at columns are stored as naive UTC (datetime.utcnow defaults), so bounds
    # must be naive too rather than using the timezone-aware _utc_now().
    now = datetime.utcnow()
    start = (now - timedelta(days=now.weekday())).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    end = start + timedelta(days=7)
    return start, end


def _goal_progress(user, goal_type: str, start: datetime, end: datetime) -> int:
    if goal_type == "practice_words":
        return (
            ExerciseLog.select(ExerciseLog.entry)
            .where(
                (ExerciseLog.user == user)
                & ExerciseLog.entry.is_null(False)
                & (ExerciseLog.created_at >= start)
                & (ExerciseLog.created_at < end)
            )
            .distinct()
            .count()
        )
    if goal_type == "practice_collections":
        return (
            PracticeSession.select(PracticeSession.collection)
            .where(
                (PracticeSession.user == user)
                & (PracticeSession.completed == True)
                & (PracticeSession.created_at >= start)
                & (PracticeSession.created_at < end)
            )
            .distinct()
            .count()
        )
    if goal_type == "add_words":
        return (
            DictionaryEntry.select()
            .where(
                (DictionaryEntry.user == user)
                & (DictionaryEntry.created_at >= start)
                & (DictionaryEntry.created_at < end)
            )
            .count()
        )
    if goal_type == "master_words":
        return (
            DictionaryEntry.select()
            .where(
                (DictionaryEntry.user == user)
                & DictionaryEntry.mastered_at.is_null(False)
                & (DictionaryEntry.mastered_at >= start)
                & (DictionaryEntry.mastered_at < end)
            )
            .count()
        )
    if goal_type == "complete_collections":
        return len(_completed_collection_ids_in_window(user, start, end))
    if goal_type == "complete_sessions":
        return (
            PracticeSession.select()
            .where(
                (PracticeSession.user == user)
                & (PracticeSession.completed == True)
                & (PracticeSession.created_at >= start)
                & (PracticeSession.created_at < end)
            )
            .count()
        )
    return 0


def _as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def _recompute_entry_probability(entry: DictionaryEntry) -> float:
    now = _utc_now()
    avg_attempt_score = (
        ExerciseLog.select(fn.AVG(ExerciseLog.attempt_score))
        .where(
            (ExerciseLog.user == entry.user)
            & (ExerciseLog.entry == entry)
        )
        .scalar()
    )

    avg_attempt_score = float(avg_attempt_score) if avg_attempt_score is not None else 2.0
    avg_attempt_score = _clamp(avg_attempt_score, 1.0, 4.0)

    # Reverse average score so higher/worse attempts increase selection probability.
    difficulty = (avg_attempt_score - 1.0) / 3.0

    last_seen_at = _as_utc(getattr(entry, "last_seen_at", None))
    if last_seen_at:
        seen_gap_days = max((now - last_seen_at).total_seconds() / 86400.0, 0.0)
        recency_boost = _clamp(seen_gap_days / 14.0, 0.0, 1.0)
    else:
        recency_boost = 1.0

    created_at = _as_utc(getattr(entry, "created_at", None))
    if created_at:
        age_days = max((now - created_at).total_seconds() / 86400.0, 0.0)
        newness_boost = 1.0 - _clamp(age_days / 30.0, 0.0, 1.0)
    else:
        newness_boost = 1.0

    # Keep current probabilities relatively high while still ranking by performance/recency/newness.
    probability = 0.55 + (0.25 * difficulty) + (0.10 * recency_boost) + (0.10 * newness_boost)
    probability = _clamp(probability, 0.15, 0.99)

    entry.probability_score = round(float(probability), 4)
    entry.save()
    return entry.probability_score


def _load_examples_from_notes(notes: str):
    try:
        data = json.loads(notes or "")
        if isinstance(data, dict):
            if isinstance(data.get("examples"), list):
                examples = []
                for item in data["examples"]:
                    if not isinstance(item, dict):
                        continue
                    danish = (item.get("danish") or item.get("example_da") or "").strip()
                    english = (item.get("english") or item.get("example_en") or "").strip()
                    if danish or english:
                        examples.append({"danish": danish, "english": english})
                if examples:
                    return _dedup_examples(examples)
            danish = (data.get("example_da") or data.get("danish") or "").strip()
            english = (data.get("example_en") or data.get("english") or "").strip()
            if danish or english:
                return _dedup_examples([{"danish": danish, "english": english}])
    except Exception:
        return []
    return []


def _save_example_to_notes(entry: DictionaryEntry, danish: str, english: str, append: bool = False, max_examples: int | None = None):
    current = [] if not append else _load_examples_from_notes(entry.notes)
    example = {"danish": danish or "", "english": english or ""}
    current.append(example)

    # Deduplicate to keep examples distinct
    unique_examples = _dedup_examples(current)

    if isinstance(max_examples, int) and max_examples > 0:
        unique_examples = unique_examples[-max_examples:]

    entry.notes = json.dumps({"examples": unique_examples})
    entry.save()


def _dedup_examples(examples):
    seen = set()
    unique = []
    for item in examples:
        danish_key = (item.get("danish") or "").strip().lower()
        english_key = (item.get("english") or "").strip().lower()
        key = (danish_key, english_key)
        if key in seen:
            continue
        seen.add(key)
        unique.append(item)
    return unique


def _normalize_example_text(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").strip().lower())


def _is_duplicate_example(existing_examples, candidate) -> bool:
    if not candidate:
        return False
    cand_da = _normalize_example_text(candidate.get("danish") or "")
    cand_en = _normalize_example_text(candidate.get("english") or "")
    for ex in existing_examples or []:
        if (
            cand_da
            and cand_da == _normalize_example_text(ex.get("danish") or "")
        ) or (
            cand_en
            and cand_en == _normalize_example_text(ex.get("english") or "")
        ):
            return True
    return False


def _generate_unique_example(entry: DictionaryEntry, max_attempts: int = 3, require_unique: bool = True):
    existing = _load_examples_from_notes(entry.notes)
    avoid = [ex.get("danish") or "" for ex in existing if ex.get("danish")]

    for attempt in range(max_attempts):
        example = None
        try:
            example = llm_actions.generate_usage_example_pair(
                entry.text or "",
                entry.translation or "",
                avoid_examples=avoid,
            )
        except Exception:
            example = None

        if not example:
            continue

        if not _is_duplicate_example(existing, example):
            return example

        avoid.append(example.get("danish") or "")

    return None if require_unique else (example if example else None)

VISIT_IDLE_GAP = timedelta(minutes=30)
VISIT_UPDATE_THROTTLE = timedelta(seconds=60)


def _track_visit(user):
    if request.path.startswith("/static/"):
        return
    now = datetime.utcnow()
    visit = (
        Visit.select()
        .where(Visit.user == user)
        .order_by(Visit.last_seen_at.desc())
        .first()
    )
    if visit is not None and (now - visit.last_seen_at) <= VISIT_IDLE_GAP:
        if (now - visit.last_seen_at) >= VISIT_UPDATE_THROTTLE:
            visit.last_seen_at = now
            visit.save()
        return
    Visit.create(user=user, started_at=now, last_seen_at=now)


@app.before_request
def load_logged_in_user():
    user_id = session.get("user_id")
    if user_id is None:
        g.user = None
        return
    g.user = User.get_or_none(User.id == user_id)
    if g.user is not None:
        _track_visit(g.user)


def login_required(view):
    @wraps(view)
    def wrapped_view(*args, **kwargs):
        if g.user is None:
            return jsonify({"error": "Authentication required."}), 401
        return view(*args, **kwargs)

    return wrapped_view


@app.route("/entries/<int:entry_id>/pronunciation", methods=["GET"])
@login_required
def entry_pronunciation(entry_id: int):
    entry = DictionaryEntry.get_or_none(
        (DictionaryEntry.id == entry_id) & (DictionaryEntry.user == g.user)
    )
    if entry is None:
        return jsonify({"error": "Entry not found."}), 404

    kind = (request.args.get("kind") or "").strip().lower()

    if kind == "example":
        danish_text = ""
        index_raw = request.args.get("index")
        examples = _load_examples_from_notes(entry.notes)
        if examples:
            if index_raw is not None:
                try:
                    idx = int(index_raw)
                    if 0 <= idx < len(examples):
                        danish_text = (examples[idx].get("danish") or "").strip()
                except ValueError:
                    danish_text = (examples[0].get("danish") or "").strip()
            else:
                danish_text = (examples[0].get("danish") or "").strip()
        if not danish_text:
            return jsonify({"error": "No Danish example available for this entry."}), 404
    else:
        danish_text = (entry.translation or "").strip()

    if not danish_text:
        return jsonify({"error": "No Danish text available for this entry."}), 400

    try:
        synthesis_input = texttospeech.SynthesisInput(text=danish_text)
        voice = texttospeech.VoiceSelectionParams(
            language_code="da-DK",
            ssml_gender=texttospeech.SsmlVoiceGender.FEMALE,
        )
        audio_config = texttospeech.AudioConfig(
            audio_encoding=texttospeech.AudioEncoding.MP3
        )
        response = _get_tts_client().synthesize_speech(
            input=synthesis_input,
            voice=voice,
            audio_config=audio_config,
        )
        audio_content = response.audio_content
        flask_response = make_response(audio_content)
        flask_response.headers["Content-Type"] = "audio/mpeg"
        flask_response.headers["Content-Length"] = str(len(audio_content))
        flask_response.headers["Cache-Control"] = "no-store"
        return flask_response
    except Exception:
        app.logger.exception("Failed to synthesize speech for entry %s", entry_id)
        return jsonify({"error": "Pronunciation is unavailable right now."}), 502


@app.route("/tts", methods=["POST"])
@login_required
def tts_text():
    data = request.get_json() or {}
    text = (data.get("text") or "").strip()
    if not text:
        return jsonify({"error": "Text is required."}), 400
    try:
        synthesis_input = texttospeech.SynthesisInput(text=text)
        voice = texttospeech.VoiceSelectionParams(
            language_code="da-DK",
            ssml_gender=texttospeech.SsmlVoiceGender.FEMALE,
        )
        audio_config = texttospeech.AudioConfig(
            audio_encoding=texttospeech.AudioEncoding.MP3
        )
        response = _get_tts_client().synthesize_speech(
            input=synthesis_input, voice=voice, audio_config=audio_config
        )
        flask_response = make_response(response.audio_content)
        flask_response.headers["Content-Type"] = "audio/mpeg"
        flask_response.headers["Cache-Control"] = "no-store"
        return flask_response
    except Exception:
        app.logger.exception("Failed to synthesize speech for text")
        return jsonify({"error": "Pronunciation is unavailable right now."}), 502


@app.route("/examples/preview", methods=["POST"])
@login_required
def examples_preview():
    data = request.get_json() or {}
    english = (data.get("english") or "").strip()
    danish = (data.get("danish") or "").strip()
    if not english or not danish:
        return jsonify({"error": "Both English and Danish are required."}), 400
    try:
        example = llm_actions.generate_usage_example_pair(english, danish)
    except Exception:
        app.logger.exception("Failed to generate preview example")
        return jsonify({"error": "Unable to generate an example right now."}), 502
    return jsonify({"danish": example.get("danish", ""), "english": example.get("english", "")})


@app.route("/")
def home():
    return render_template("index.html")


@app.route("/sw.js")
def service_worker():
    response = send_from_directory("static", "sw.js", mimetype="application/javascript")
    response.headers["Service-Worker-Allowed"] = "/"
    response.headers["Cache-Control"] = "no-cache"
    return response


@app.route("/auth/status", methods=["GET"])
def auth_status():
    if g.user is None:
        return jsonify({"authenticated": False})
    return jsonify({"authenticated": True, "username": g.user.username})


@app.route("/register", methods=["POST"])
def register():
    data = request.get_json() or {}
    username = (data.get("username") or "").strip()
    password = (data.get("password") or "").strip()

    if not username or not password:
        return jsonify({"error": "Username and password are required."}), 400

    if User.select().where(User.username == username).exists():
        return jsonify({"error": "Username already taken."}), 409

    password_hash = generate_password_hash(password)
    user = User.create(username=username, password_hash=password_hash)
    session.permanent = True
    session["user_id"] = user.id
    return jsonify({"status": "success", "username": user.username})


@app.route("/login", methods=["POST"])
def login():
    data = request.get_json() or {}
    username = (data.get("username") or "").strip()
    password = (data.get("password") or "").strip()

    if not username or not password:
        return jsonify({"error": "Username and password are required."}), 400

    user = User.get_or_none(User.username == username)
    if user is None or not check_password_hash(user.password_hash, password):
        return jsonify({"error": "Invalid credentials."}), 401

    session.permanent = True
    session["user_id"] = user.id
    LoginEvent.create(user=user)
    return jsonify({"status": "success", "username": user.username})


@app.route("/logout", methods=["POST"])
@login_required
def logout():
    session.pop("user_id", None)
    return jsonify({"status": "success"})


@app.route("/translate", methods=["POST"])
def translate():
    data = request.get_json() or {}
    content = (data.get("text") or "").strip()
    direction = (data.get("direction") or "en-da").lower()

    if not content:
        return jsonify({"translation": "No text provided"})

    try:
        if direction == "da-en":
            translation = llm_actions.get_translation_to_english(content)
        elif direction == "en-da":
            translation = llm_actions.get_translation(content)
        else:
            return jsonify({"error": "Unsupported translation direction."}), 400
    except Exception:
        app.logger.exception("Translation failed for direction %s", direction)
        return jsonify({"error": "Translation service unavailable."}), 502

    return jsonify({"translation": translation})


@app.route("/spellcheck", methods=["POST"])
def spellcheck():
    data = request.get_json() or {}
    text = (data.get("text") or "").strip()
    language = (data.get("language") or "").lower()

    if not text or language not in ("da", "en"):
        return jsonify({"suggestion": text})

    try:
        suggestion = llm_actions.check_spelling(text, language)
    except Exception:
        app.logger.exception("Spellcheck failed for language %s", language)
        return jsonify({"suggestion": text})

    return jsonify({"suggestion": suggestion})

@app.route("/collections", methods=["GET"])
@login_required
def list_collections():
    mastered_ids = _get_mastered_entry_ids(g.user)
    entries_by_collection = {}
    for entry in DictionaryEntry.select(DictionaryEntry.id, DictionaryEntry.collection).where(
        DictionaryEntry.user == g.user
    ):
        entries_by_collection.setdefault(entry.collection_id, []).append(entry.id)

    collections = []
    for c in (
        WordCollection.select()
        .where(WordCollection.user == g.user)
        .order_by(WordCollection.id)
    ):
        entry_ids = entries_by_collection.get(c.id, [])
        mastered_count = sum(1 for eid in entry_ids if eid in mastered_ids)
        collections.append({
            "id": c.id,
            "name": c.name,
            "mastered_count": mastered_count,
            "total_count": len(entry_ids),
        })
    # Keep the Unsorted collection last regardless of creation order.
    collections.sort(key=lambda c: c["name"] == "Unsorted")
    return jsonify({"collections": collections})


@app.route("/collections", methods=["POST"])
@login_required
def create_collection():
    data = request.get_json() or {}
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "Collection name is required."}), 400
    collection = WordCollection.create(user=g.user, name=name)
    return jsonify({"id": collection.id, "name": collection.name})


@app.route("/collections/<int:cid>", methods=["PUT"])
@login_required
def rename_collection(cid):
    collection = WordCollection.get_or_none(
        (WordCollection.id == cid) & (WordCollection.user == g.user)
    )
    if collection is None:
        return jsonify({"error": "Collection not found."}), 404
    data = request.get_json() or {}
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "Collection name is required."}), 400
    collection.name = name
    collection.save()
    return jsonify({"id": collection.id, "name": collection.name})


@app.route("/collections/<int:cid>", methods=["DELETE"])
@login_required
def delete_collection(cid):
    collection = WordCollection.get_or_none(
        (WordCollection.id == cid) & (WordCollection.user == g.user)
    )
    if collection is None:
        return jsonify({"error": "Collection not found."}), 404
    if collection.name == "Unsorted":
        return jsonify({"error": "The Unsorted collection can't be deleted."}), 400

    default_coll = _get_or_create_default_collection(g.user)
    DictionaryEntry.update(collection=default_coll).where(
        DictionaryEntry.collection == collection
    ).execute()
    PracticeSession.delete().where(PracticeSession.collection == collection).execute()
    collection.delete_instance()
    return jsonify({"ok": True})


@app.route("/collections/<int:cid>/sessions", methods=["POST"])
@login_required
def create_collection_session(cid):
    collection = WordCollection.get_or_none(
        (WordCollection.id == cid) & (WordCollection.user == g.user)
    )
    if collection is None:
        return jsonify({"error": "Collection not found."}), 404

    data = request.get_json(silent=True) or {}
    session_key = (data.get("session_key") or "").strip() or None
    now = datetime.utcnow()

    open_session = None
    if session_key:
        open_session = (
            PracticeSession.select()
            .where(
                (PracticeSession.user == g.user)
                & (PracticeSession.collection == collection)
                & (PracticeSession.session_key == session_key)
                & (PracticeSession.completed == False)
            )
            .order_by(PracticeSession.started_at.desc())
            .first()
        )

    if open_session is not None:
        started_at = open_session.started_at or now
        open_session.completed = True
        open_session.created_at = now
        open_session.duration_seconds = max(0, int((now - started_at).total_seconds()))
        open_session.save()
    else:
        # No matching "opened" row (older client, or the beacon call failed) — fall
        # back to recording a bare completion, as before.
        PracticeSession.create(user=g.user, collection=collection, session_key=session_key, completed=True)

    User.update(
        lifetime_sessions_completed=User.lifetime_sessions_completed + 1
    ).where(User.id == g.user.id).execute()
    return jsonify({"ok": True})


@app.route("/collections/<int:cid>/sessions/start", methods=["POST"])
@login_required
def start_collection_session(cid):
    collection = WordCollection.get_or_none(
        (WordCollection.id == cid) & (WordCollection.user == g.user)
    )
    if collection is None:
        return jsonify({"error": "Collection not found."}), 404

    data = request.get_json(silent=True) or {}
    session_key = (data.get("session_key") or "").strip() or None
    practice_session = PracticeSession.create(
        user=g.user, collection=collection, session_key=session_key, completed=False
    )
    return jsonify({"ok": True, "session_id": practice_session.id})


@app.route("/collections/<int:cid>/session-words", methods=["GET"])
@login_required
def collection_session_words(cid):
    collection = WordCollection.get_or_none(
        (WordCollection.id == cid) & (WordCollection.user == g.user)
    )
    if collection is None:
        return jsonify({"error": "Collection not found."}), 404
    selected = _select_session_words(g.user, collection, count=6)
    return jsonify({"entry_ids": [e.id for e in selected]})


@app.route("/collections/<int:cid>/stats", methods=["GET"])
@login_required
def collection_stats(cid):
    collection = WordCollection.get_or_none(
        (WordCollection.id == cid) & (WordCollection.user == g.user)
    )
    if collection is None:
        return jsonify({"error": "Collection not found."}), 404

    mastered_ids = _get_mastered_entry_ids(g.user)
    entry_ids = [
        e.id
        for e in DictionaryEntry.select(DictionaryEntry.id).where(
            (DictionaryEntry.collection == collection) & (DictionaryEntry.user == g.user)
        )
    ]
    mastered_count = sum(1 for eid in entry_ids if eid in mastered_ids)
    return jsonify({"mastered_count": mastered_count, "total_count": len(entry_ids)})


@app.route("/goals", methods=["GET"])
@login_required
def get_goals():
    start, end = _week_bounds()
    current_week_start_date = start.date()
    current_week_end_date = (end - timedelta(days=1)).date()

    pending = (
        GoalCommitment.select(GoalCommitment.week_start)
        .where(
            (GoalCommitment.user == g.user)
            & (GoalCommitment.week_start < current_week_start_date)
            & (GoalCommitment.finalized == False)
        )
        .order_by(GoalCommitment.week_start.asc())
        .first()
    )
    if pending:
        review_start_dt = datetime.combine(pending.week_start, datetime.min.time())
        review_end_dt = review_start_dt + timedelta(days=7)
        rows = GoalCommitment.select().where(
            (GoalCommitment.user == g.user) & (GoalCommitment.week_start == pending.week_start)
        ).order_by(GoalCommitment.id)
        goals = [{
            "id": r.id, "goal_type": r.goal_type, "target": r.target,
            "label": _goal_label(r.goal_type, r.target),
            # Prefer a frozen final_result if one is already stored; otherwise compute
            # the week's progress from its real date window.
            "progress": (
                r.final_result if r.final_result is not None
                else _goal_progress(g.user, r.goal_type, review_start_dt, review_end_dt)
            ),
        } for r in rows]
        return jsonify({
            "state": "review",
            "week_start": pending.week_start.isoformat(),
            "week_end": (review_end_dt - timedelta(days=1)).date().isoformat(),
            "goals": goals,
        })

    existing = list(GoalCommitment.select().where(
        (GoalCommitment.user == g.user) & (GoalCommitment.week_start == current_week_start_date)
    ).order_by(GoalCommitment.id))

    if not existing:
        return jsonify({
            "state": "setup",
            "week_start": current_week_start_date.isoformat(),
            "week_end": current_week_end_date.isoformat(),
            "catalog": _build_setup_catalog(g.user),
        })

    goals = [{
        "id": r.id, "goal_type": r.goal_type, "target": r.target,
        "label": _goal_label(r.goal_type, r.target),
        "progress": _goal_progress(g.user, r.goal_type, start, end),
    } for r in existing]
    return jsonify({
        "state": "active",
        "week_start": current_week_start_date.isoformat(),
        "week_end": current_week_end_date.isoformat(),
        "goals": goals,
    })


@app.route("/goals/acknowledge-review", methods=["POST"])
@login_required
def acknowledge_goal_review():
    start, _ = _week_bounds()
    pending = (
        GoalCommitment.select(GoalCommitment.week_start)
        .where(
            (GoalCommitment.user == g.user)
            & (GoalCommitment.week_start < start.date())
            & (GoalCommitment.finalized == False)
        )
        .order_by(GoalCommitment.week_start.asc())
        .first()
    )
    if pending is None:
        return jsonify({"error": "No pending review."}), 400

    review_start_dt = datetime.combine(pending.week_start, datetime.min.time())
    review_end_dt = review_start_dt + timedelta(days=7)
    now = datetime.utcnow()

    rows = GoalCommitment.select().where(
        (GoalCommitment.user == g.user) & (GoalCommitment.week_start == pending.week_start)
    )
    for r in rows:
        # Only freeze the result once. A stored final_result must survive a repeated
        # acknowledgement rather than being recomputed against a stale window.
        if r.final_result is None:
            r.final_result = _goal_progress(g.user, r.goal_type, review_start_dt, review_end_dt)
        r.finalized = True
        r.acknowledged_at = now
        r.save()

    return jsonify({"ok": True})


@app.route("/goals/commit", methods=["POST"])
@login_required
def commit_goals():
    start, end = _week_bounds()
    current_week_start_date = start.date()
    current_week_end_date = (end - timedelta(days=1)).date()

    pending_review_exists = GoalCommitment.select().where(
        (GoalCommitment.user == g.user)
        & (GoalCommitment.week_start < current_week_start_date)
        & (GoalCommitment.finalized == False)
    ).exists()
    if pending_review_exists:
        return jsonify({"error": "Please review last week's results first."}), 409

    if GoalCommitment.select().where(
        (GoalCommitment.user == g.user) & (GoalCommitment.week_start == current_week_start_date)
    ).exists():
        return jsonify({"error": "Goals for this week are already committed."}), 409

    data = request.get_json() or {}
    items = data.get("goals")
    if not isinstance(items, list) or not items:
        return jsonify({"error": "Select at least one goal to commit to."}), 400

    to_create = []
    seen_types = set()
    for item in items:
        goal_type = (item or {}).get("goal_type")
        if goal_type not in GOAL_TYPES or goal_type in seen_types:
            return jsonify({"error": "Invalid goal selection."}), 400
        try:
            target = int(item.get("target"))
        except (TypeError, ValueError):
            return jsonify({"error": "target must be a whole number."}), 400
        if target < 1:
            return jsonify({"error": "target must be at least 1."}), 400
        seen_types.add(goal_type)
        to_create.append((goal_type, target))

    for goal_type, target in to_create:
        GoalCommitment.create(
            user=g.user, goal_type=goal_type, target=target,
            recommended_target=_recommended_target_for_user(g.user, goal_type),
            week_start=current_week_start_date, week_end=current_week_end_date,
        )

    return get_goals()  # re-run state computation; will now report state="active"


_HISTORY_EPOCH = datetime(2000, 1, 1)


@app.route("/goals/history", methods=["GET"])
@login_required
def goals_history():
    rows = list(
        GoalCommitment.select()
        .where((GoalCommitment.user == g.user) & (GoalCommitment.finalized == True))
        .order_by(GoalCommitment.week_start.desc(), GoalCommitment.id)
    )

    weeks_map = {}
    for r in rows:
        weeks_map.setdefault(r.week_start, []).append(r)

    weeks = []
    for week_start in sorted(weeks_map.keys(), reverse=True):
        commitments = weeks_map[week_start]
        weeks.append({
            "week_start": week_start.isoformat(),
            "week_end": commitments[0].week_end.isoformat(),
            "goals": [{
                "goal_type": c.goal_type, "target": c.target,
                "label": _goal_label(c.goal_type, c.target),
                "final_result": c.final_result or 0,
                "met": (c.final_result or 0) >= c.target,
            } for c in commitments],
        })

    # "Mastered" mirrors the practice tab: the sum of each collection's current mastered_count.
    # _get_mastered_entry_ids can include ids from logs on since-deleted entries, so intersect
    # with entries that still exist.
    existing_entry_ids = {
        e.id for e in DictionaryEntry.select(DictionaryEntry.id).where(DictionaryEntry.user == g.user)
    }
    total_words_mastered = len(_get_mastered_entry_ids(g.user) & existing_entry_ids)
    total_words_added = len(existing_entry_ids)
    total_collections_completed = len(
        _completed_collection_ids_in_window(g.user, _HISTORY_EPOCH, datetime.utcnow() + timedelta(days=1))
    )

    per_type_totals = {}
    for r in rows:
        bucket = per_type_totals.setdefault(r.goal_type, [0, 0])
        bucket[1] += 1
        if (r.final_result or 0) >= r.target:
            bucket[0] += 1
    rates = {gt: met / total for gt, (met, total) in per_type_totals.items() if total > 0}
    best_goal_type = max(rates, key=rates.get) if rates else None
    worst_goal_type = min(rates, key=rates.get) if rates else None
    if worst_goal_type == best_goal_type:
        worst_goal_type = None

    streak = 0
    for week_start in sorted(weeks_map.keys(), reverse=True):
        commitments = weeks_map[week_start]
        if commitments and all((c.final_result or 0) >= c.target for c in commitments):
            streak += 1
        else:
            break

    summary = {
        "total_words_mastered": total_words_mastered,
        "total_words_added": total_words_added,
        "total_sessions_completed": g.user.lifetime_sessions_completed,
        "total_collections_completed": total_collections_completed,
        "best_goal_type": (
            {"goal_type": best_goal_type, "label": GOAL_TYPE_NAMES[best_goal_type], "rate": rates[best_goal_type]}
            if best_goal_type else None
        ),
        "worst_goal_type": (
            {"goal_type": worst_goal_type, "label": GOAL_TYPE_NAMES[worst_goal_type], "rate": rates[worst_goal_type]}
            if worst_goal_type else None
        ),
        "current_streak_weeks": streak,
    }

    return jsonify({"weeks": weeks, "summary": summary})


@app.route("/achievements/timeline", methods=["GET"])
@login_required
def achievements_timeline():
    """Cumulative words-added and words-mastered counts by date, across all history."""
    added_dates = [
        row.created_at.date()
        for row in DictionaryEntry.select(DictionaryEntry.created_at).where(
            (DictionaryEntry.user == g.user) & DictionaryEntry.created_at.is_null(False)
        )
    ]
    mastered_dates = [
        row.first_mastered_at.date()
        for row in DictionaryEntry.select(DictionaryEntry.first_mastered_at).where(
            (DictionaryEntry.user == g.user) & DictionaryEntry.first_mastered_at.is_null(False)
        )
    ]

    added_counts = Counter(added_dates)
    mastered_counts = Counter(mastered_dates)

    all_dates = sorted(set(added_counts) | set(mastered_counts))
    if not all_dates:
        return jsonify({"points": []})

    today = datetime.utcnow().date()
    cutoff_year = today.year if today >= today.replace(month=3, day=1) else today.year - 1
    cutoff = today.replace(year=cutoff_year, month=3, day=1)

    points = []
    running_added = 0
    running_mastered = 0
    baseline_emitted = False
    for day in all_dates:
        if day < cutoff:
            running_added += added_counts.get(day, 0)
            running_mastered += mastered_counts.get(day, 0)
            continue
        if not baseline_emitted:
            points.append({
                "date": cutoff.isoformat(),
                "words_added": running_added,
                "words_mastered": running_mastered,
            })
            baseline_emitted = True
        running_added += added_counts.get(day, 0)
        running_mastered += mastered_counts.get(day, 0)
        points.append({
            "date": day.isoformat(),
            "words_added": running_added,
            "words_mastered": running_mastered,
        })

    if not baseline_emitted:
        # All history predates the cutoff — still anchor the chart at March 1st.
        points.append({
            "date": cutoff.isoformat(),
            "words_added": running_added,
            "words_mastered": running_mastered,
        })

    return jsonify({"points": points})


@app.route("/save", methods=["POST"])
@login_required
def add_entry():
    data = request.get_json() or {}
    english_text = (data.get("english") or data.get("text") or "").strip()
    danish_text = (data.get("danish") or data.get("translation") or "").strip()
    notes = ""
    is_external_input = not bool(data.get("internal")) and not bool(data.get("is_internal"))
    if "is_external_input" in data:
        try:
            is_external_input = bool(data.get("is_external_input"))
        except Exception:
            pass

    if not english_text or not danish_text:
        return jsonify({"error": "English and Danish texts are required."}), 400

    # Resolve collection: use provided id, else fall back to the user's Unsorted collection.
    collection = None
    raw_collection_id = data.get("collection_id")
    if raw_collection_id is not None:
        try:
            cid = int(raw_collection_id)
            collection = WordCollection.get_or_none(
                (WordCollection.id == cid) & (WordCollection.user == g.user)
            )
        except (TypeError, ValueError):
            pass
    if collection is None:
        collection = _get_or_create_default_collection(g.user)

    dictionary_entry = DictionaryEntry.create(
        user=g.user,
        collection=collection,
        text=english_text,
        translation=danish_text,
        notes=notes,
        is_external_input=is_external_input,
    )

    return jsonify({"status": "success", "message": "Entry saved successfully", "collection_id": collection.id})


@app.route("/entries", methods=["GET"])
@login_required
def list_entries():
    exercise_counts = {
        item.entry_id: item.exercise_count
        for item in (
            ExerciseLog.select(
                ExerciseLog.entry,
                fn.COUNT(ExerciseLog.id).alias("exercise_count"),
            )
            .where(
                (ExerciseLog.user == g.user)
                & ExerciseLog.entry.is_null(False)
            )
            .group_by(ExerciseLog.entry)
        )
    }
    mastered_ids = _get_mastered_entry_ids(g.user)

    entries = [
        {
            "id": entry.id,
            "text": entry.text,
            "translation": entry.translation,
            "created_at": entry.created_at.isoformat() if getattr(entry, "created_at", None) else None,
            "notes": entry.notes,
            "is_external_input": bool(getattr(entry, "is_external_input", True)),
            "exercise_count": int(exercise_counts.get(entry.id, 0)),
            "probability_score": float(getattr(entry, "probability_score", 0.8) or 0.8),
            "is_mastered": entry.id in mastered_ids,
            "example": (_load_examples_from_notes(entry.notes) or [None])[0],
            "examples": _load_examples_from_notes(entry.notes),
            "collection_id": entry.collection_id,
        }
        for entry in (
            DictionaryEntry.select()
            .where(DictionaryEntry.user == g.user)
            .order_by(DictionaryEntry.id.desc())
        )
    ]
    return jsonify({"entries": entries})


def _daily_counts(model, date_field, days: int):
    today = _utc_now().date()
    start_date = today - timedelta(days=days - 1)
    date_expr = fn.DATE(date_field)

    query = (
        model.select(
            date_expr.alias("day"),
            fn.COUNT(model.id).alias("count"),
        )
        .where(
            (model.user == g.user)
            & (date_field.is_null(False))
            & (date_field >= start_date)
        )
        .group_by(date_expr)
        .order_by(date_expr)
    )

    results = []
    for row in query.dicts():
        iso_day = _to_iso_date(row.get("day"))
        results.append({"date": iso_day, "count": row.get("count", 0)})
    # Pad missing days with zeros for the full window
    counts_map = {item["date"]: item["count"] for item in results}
    padded = []
    for offset in range(days - 1, -1, -1):
        day = start_date + timedelta(days=offset)
        key = _to_iso_date(day)
        padded.append({"date": key, "count": counts_map.get(key, 0)})
    return padded, start_date, today


def _daily_totals(model, date_field, count_field, days: int):
    today = _utc_now().date()
    start_date = today - timedelta(days=days - 1)
    date_expr = date_field

    query = (
        model.select(
            date_expr.alias("day"),
            fn.SUM(count_field).alias("count"),
        )
        .where(
            (model.user == g.user)
            & (date_field.is_null(False))
            & (date_field >= start_date)
        )
        .group_by(date_expr)
        .order_by(date_expr)
    )

    results = []
    for row in query.dicts():
        iso_day = _to_iso_date(row.get("day"))
        results.append({"date": iso_day, "count": row.get("count", 0) or 0})

    counts_map = {item["date"]: item["count"] for item in results}
    padded = []
    for offset in range(days - 1, -1, -1):
        day = start_date + timedelta(days=offset)
        key = _to_iso_date(day)
        padded.append({"date": key, "count": counts_map.get(key, 0)})
    return padded, start_date, today


@app.route("/progress/daily", methods=["GET"])
@login_required
def progress_daily():
    days_param = request.args.get("days")
    try:
        days = int(days_param) if days_param else 7
    except (TypeError, ValueError):
        days = 7

    days = max(1, min(days, 90))

    word_days, start_date, today = _daily_counts(DictionaryEntry, DictionaryEntry.created_at, days)
    exercise_days, _, _ = _daily_totals(DailyExerciseTotal, DailyExerciseTotal.day, DailyExerciseTotal.count, days)

    total_entries = (
        DictionaryEntry.select()
        .where(DictionaryEntry.user == g.user)
        .count()
    )
    total_exercises = (
        DailyExerciseTotal.select(fn.SUM(DailyExerciseTotal.count))
        .where(DailyExerciseTotal.user == g.user)
        .scalar() or 0
    )

    return jsonify(
        {
            "words": word_days,
            "exercises": exercise_days,
            "total_entries": total_entries,
            "total_exercises": total_exercises,
            "start_date": start_date.isoformat(),
            "end_date": today.isoformat(),
            "window_days": days,
        }
    )


@app.route("/progress/goals", methods=["GET"])
@login_required
def progress_goals():
    total_completed = (
        PracticeSession.select()
        .where((PracticeSession.user == g.user) & (PracticeSession.completed == True))
        .count()
    )

    rows = (
        WordCollection.select(
            WordCollection.id,
            WordCollection.name,
            fn.COUNT(PracticeSession.id).alias("completed_count"),
        )
        .join(
            PracticeSession,
            JOIN.LEFT_OUTER,
            on=((PracticeSession.collection == WordCollection.id) & (PracticeSession.completed == True)),
        )
        .where(WordCollection.user == g.user)
        .group_by(WordCollection.id, WordCollection.name)
        .order_by(WordCollection.name)
    )

    by_collection = [
        {
            "collection_id": row["id"],
            "name": row["name"],
            "completed_count": row["completed_count"] or 0,
        }
        for row in rows.dicts()
    ]

    return jsonify({"total_completed": total_completed, "by_collection": by_collection})


@app.route("/progress/exercise", methods=["POST"])
@login_required
def progress_exercise():
    data = request.get_json() or {}
    kind = (data.get("kind") or "practise").strip() or "practise"
    try:
        attempt_score = int(data.get("attempt_score", 1))
    except (TypeError, ValueError):
        attempt_score = 1
    attempt_score = max(1, min(attempt_score, 4))
    try:
        entry_id = int(data.get("entry_id")) if data.get("entry_id") is not None else None
    except (TypeError, ValueError):
        entry_id = None
    session_key = (data.get("session_key") or "").strip() or None

    entry = None
    if entry_id and entry_id > 0:
        entry = DictionaryEntry.get_or_none(
            (DictionaryEntry.id == entry_id) & (DictionaryEntry.user == g.user)
        )

    today = _utc_now().date()
    existing = DailyExerciseTotal.get_or_none(
        (DailyExerciseTotal.user == g.user) & (DailyExerciseTotal.day == today)
    )
    if existing:
        DailyExerciseTotal.update(count=DailyExerciseTotal.count + 1).where(
            (DailyExerciseTotal.user == g.user) & (DailyExerciseTotal.day == today)
        ).execute()
    else:
        DailyExerciseTotal.create(user=g.user, day=today, count=1)

    now = datetime.utcnow()
    ExerciseLog.create(
        user=g.user,
        entry=entry,
        kind=kind,
        attempt_score=attempt_score,
        created_at=now,
        session_key=session_key,
    )

    probability_score = None
    if entry is not None:
        try:
            _update_entry_progress_fields(entry, now)
        except Exception:
            app.logger.exception("Unable to update mastery fields for entry %s", entry.id)
        try:
            probability_score = _recompute_entry_probability(entry)
        except Exception:
            app.logger.exception("Unable to recompute probability_score for entry %s", entry.id)

    return jsonify({"status": "ok", "probability_score": probability_score})


@app.route("/practise/entry-seen", methods=["POST"])
@login_required
def practise_entry_seen():
    data = request.get_json() or {}
    entry_id = data.get("entry_id")
    if not entry_id:
        return jsonify({"error": "entry_id is required."}), 400

    entry = DictionaryEntry.get_or_none(
        (DictionaryEntry.id == entry_id) & (DictionaryEntry.user == g.user)
    )
    if entry is None:
        return jsonify({"error": "Entry not found."}), 404

    entry.last_seen_at = _utc_now()
    entry.save()
    probability_score = _recompute_entry_probability(entry)

    return jsonify({"status": "ok", "entry_id": entry.id, "probability_score": probability_score})


@app.route("/entries/<int:entry_id>/example", methods=["POST"])
@login_required
def entry_example(entry_id: int):
    entry = DictionaryEntry.get_or_none(
        (DictionaryEntry.id == entry_id) & (DictionaryEntry.user == g.user)
    )
    if entry is None:
        return jsonify({"error": "Entry not found."}), 404

    target_text = (entry.text or "").strip()
    target_translation = (entry.translation or "").strip()
    if not target_text or not target_translation:
        return jsonify({"error": "The entry is missing a word or translation."}), 400

    force_refresh = (request.args.get("force") or "").lower() in ("1", "true", "yes", "refresh")
    append = (request.args.get("append") or "").lower() in ("1", "true", "yes", "append")

    if not force_refresh and not append:
        cached = _load_example_from_notes(entry)
        if cached:
            return jsonify({"example": cached, "examples": _load_examples_from_notes(entry.notes)})

    try:
        example = _generate_unique_example(entry, require_unique=False)
    except ValueError as exc:
        return jsonify({"error": str(exc) or "Unable to generate an example."}), 400
    except Exception:
        app.logger.exception("Failed to generate usage example for entry %s", entry_id)
        return jsonify({"error": "Unable to generate an example right now."}), 502

    if not example or not (example.get("danish") or example.get("english")):
        return jsonify({"error": "No example was generated."}), 502

    _save_example_to_notes(
        entry,
        example.get("danish") or "",
        example.get("english") or "",
        append=append,
    )

    examples = _load_examples_from_notes(entry.notes)

    return jsonify({"example": example, "examples": examples})


@app.route("/entries/<int:entry_id>", methods=["DELETE"])
@login_required
def delete_entry(entry_id: int):
    entry = DictionaryEntry.get_or_none(
        (DictionaryEntry.id == entry_id) & (DictionaryEntry.user == g.user)
    )
    if entry is None:
        return jsonify({"error": "Entry not found."}), 404

    entry.delete_instance()
    return jsonify({"status": "success"})


@app.route("/entries/<int:entry_id>/examples/<int:example_index>", methods=["DELETE"])
@login_required
def delete_entry_example(entry_id: int, example_index: int):
    entry = DictionaryEntry.get_or_none(
        (DictionaryEntry.id == entry_id) & (DictionaryEntry.user == g.user)
    )
    if entry is None:
        return jsonify({"error": "Entry not found."}), 404

    examples = _load_examples_from_notes(entry.notes)
    if example_index < 0 or example_index >= len(examples):
        return jsonify({"error": "Example not found."}), 404

    del examples[example_index]
    entry.notes = json.dumps({"examples": examples})
    entry.save()

    return jsonify({"status": "success", "examples": examples})


@app.route("/practise/ai", methods=["POST"])
@login_required
def ai_practise():
    data = request.get_json() or {}
    entry_id = data.get("entry_id")
    if not entry_id:
        return jsonify({"error": "entry_id is required."}), 400

    entry = DictionaryEntry.get_or_none(
        (DictionaryEntry.id == entry_id) & (DictionaryEntry.user == g.user)
    )
    if entry is None:
        return jsonify({"error": "Entry not found."}), 404

    target_text = (entry.text or "").strip()
    target_translation = (entry.translation or "").strip()
    if not target_text or not target_translation:
        return jsonify({"error": "The selected entry is missing a translation."}), 400

    try:
        ai_set = llm_actions.generate_ai_practise_cards(target_text, target_translation)
    except ValueError as exc:
        return jsonify({"error": str(exc) or "Unable to prepare AI practise."}), 502
    except Exception:
        app.logger.exception("Failed to generate AI practise for entry %s", entry_id)
        return jsonify({"error": "Unable to prepare AI practise."}), 500

    options = [
        {
            "id": f"entry-{entry.id}",
            "label": target_text,
            "is_correct": True,
            "metadata": {
                "translation": target_translation,
                "note": "",
                "source": "saved",
            },
        }
    ]

    for index, distractor in enumerate(ai_set["distractors"]):
        label = (distractor.get("text") or "").strip()
        if not label:
            continue
        options.append(
            {
                "id": f"distractor-{index}",
                "label": label,
                "is_correct": False,
                "metadata": {
                    "translation": (distractor.get("translation") or "").strip(),
                    "note": (distractor.get("note") or "").strip(),
                    "source": "ai",
                },
            }
        )

    if len(options) < 4:
        return jsonify({"error": "Unable to prepare enough flashcards."}), 502

    return jsonify(
        {
            "prompt": target_translation,
            "part_of_speech": ai_set["part_of_speech"],
            "target_text": target_text,
            "options": options,
        }
    )


def _mask_example_sentence(example: str, target: str) -> str:
    example = (example or "").strip()
    target = (target or "").strip()
    if not example:
        return ""
    if not target:
        return example
    pattern = re.compile(re.escape(target), re.IGNORECASE)
    if pattern.search(example):
        return pattern.sub("_____", example, count=1)
    return f"_____ {example}"


@app.route("/practise/mc-distractors", methods=["POST"])
@login_required
def practise_mc_distractors():
    data = request.get_json() or {}
    entry_id = data.get("entry_id")
    if not entry_id:
        return jsonify({"error": "entry_id is required."}), 400

    entry = DictionaryEntry.get_or_none(
        (DictionaryEntry.id == entry_id) & (DictionaryEntry.user == g.user)
    )
    if entry is None:
        return jsonify({"error": "Entry not found."}), 404

    target_text = (entry.text or "").strip()
    target_translation = (entry.translation or "").strip()
    if not target_text or not target_translation:
        return jsonify({"error": "The selected entry is missing a translation."}), 400

    try:
        ai_set = llm_actions.generate_ai_practise_cards(target_text, target_translation)
    except ValueError as exc:
        return jsonify({"error": str(exc) or "Unable to prepare distractors."}), 502
    except Exception:
        app.logger.exception("Failed to generate MC distractors for entry %s", entry_id)
        return jsonify({"error": "Unable to prepare distractors."}), 500

    return jsonify(
        {
            "part_of_speech": ai_set["part_of_speech"],
            "distractors": [
                {"text": d["text"], "translation": d["translation"]}
                for d in ai_set["distractors"]
            ],
        }
    )


@app.route("/practise/cloze", methods=["POST"])
@login_required
def practise_cloze():
    data = request.get_json() or {}
    entry_id = data.get("entry_id")
    if not entry_id:
        return jsonify({"error": "entry_id is required."}), 400

    entry = DictionaryEntry.get_or_none(
        (DictionaryEntry.id == entry_id) & (DictionaryEntry.user == g.user)
    )
    if entry is None:
        return jsonify({"error": "Entry not found."}), 404

    target_text = (entry.text or "").strip()
    target_translation = (entry.translation or "").strip()
    if not target_text or not target_translation:
        return jsonify({"error": "The selected entry is missing a translation."}), 400

    examples = _load_examples_from_notes(entry.notes)

    # Always try to generate a fresh, non-repeating example
    example = None
    try:
        example = _generate_unique_example(entry, require_unique=True)
    except Exception:
        app.logger.exception("Failed to generate example for cloze practise %s", entry_id)
        example = None

    # If generation failed, fall back to any cached example just to keep flow alive
    if not example and examples:
        example = random.choice(examples)

    if example and not _is_duplicate_example(examples, example):
        examples.append(example)
        _save_example_to_notes(
            entry,
            example.get("danish") or "",
            example.get("english") or "",
            append=True,
            max_examples=5,
        )

    if not example:
        return jsonify({"error": "Unable to create a sentence right now."}), 502

    danish_example = (example.get("danish") or "").strip()
    cloze_prompt = _mask_example_sentence(danish_example, target_translation)
    if not cloze_prompt:
        return jsonify({"error": "Unable to prepare a sentence."}), 502

    return jsonify(
        {
            "prompt": cloze_prompt,
            "answer": target_translation,
            "hint_en": target_text,
            "translation": (example.get("english") or "").strip(),
        }
    )


if __name__ == "__main__":
    import os
    port = int(os.environ.get("PORT", 5000))
    app.run(host="0.0.0.0", port=port)
