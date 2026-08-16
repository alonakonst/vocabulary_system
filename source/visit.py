"""Tracks how long a user is actively using the app per visit.

A visit starts on a user's first authenticated request and its last_seen_at
keeps extending as long as requests keep arriving within VISIT_IDLE_GAP of
each other (see server.py); a longer gap starts a new visit. Duration is
simply last_seen_at - started_at, so there's no separate "close" step.
"""
from datetime import datetime

from peewee import DateTimeField, ForeignKeyField

from .base import Base
from .user import User


class Visit(Base):
    user = ForeignKeyField(User, backref="visits", on_delete="CASCADE")
    started_at = DateTimeField(default=datetime.utcnow, null=False)
    last_seen_at = DateTimeField(default=datetime.utcnow, null=False)


__all__ = ["Visit"]
