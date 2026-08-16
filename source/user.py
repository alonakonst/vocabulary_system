"""User model for authentication."""
from datetime import datetime

from peewee import CharField, DateTimeField, IntegerField

from .base import Base


class User(Base):
    username = CharField(unique=True)
    password_hash = CharField()
    lifetime_sessions_completed = IntegerField(default=0, null=False)
    created_at = DateTimeField(default=datetime.utcnow, null=True)


__all__ = ["User"]
