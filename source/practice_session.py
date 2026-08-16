"""Tracks practice sessions per collection, from open through completion."""
from datetime import datetime

from peewee import BooleanField, CharField, DateTimeField, ForeignKeyField, IntegerField

from .base import Base
from .user import User
from .word_collection import WordCollection


class PracticeSession(Base):
    user = ForeignKeyField(User, backref="practice_sessions", on_delete="CASCADE")
    collection = ForeignKeyField(WordCollection, backref="sessions", on_delete="CASCADE")
    # created_at is the completion timestamp (kept for backward compatibility with
    # existing goal-progress queries, which predate the "opened" state below).
    created_at = DateTimeField(default=datetime.utcnow)
    # Client-generated key shared with ExerciseLog rows from the same practice run;
    # lets a "start" row and its later "complete" update be matched up.
    session_key = CharField(null=True)
    started_at = DateTimeField(default=datetime.utcnow, null=True)
    # Defaults to True so rows created by any code path that doesn't set it explicitly
    # (including pre-existing rows, which were only ever created on completion) keep
    # their old meaning.
    completed = BooleanField(default=True, null=False)
    duration_seconds = IntegerField(null=True)
