"""One row per successful login, used for usage-tracking (login days, login count)."""
from datetime import datetime

from peewee import DateTimeField, ForeignKeyField

from .base import Base
from .user import User


class LoginEvent(Base):
    user = ForeignKeyField(User, backref="login_events", on_delete="CASCADE")
    created_at = DateTimeField(default=datetime.utcnow, null=False)


__all__ = ["LoginEvent"]
