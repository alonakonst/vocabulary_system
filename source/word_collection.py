"""Collections for grouping saved dictionary entries per user."""
from peewee import CharField, ForeignKeyField

from .base import Base
from .user import User


class WordCollection(Base):
    user = ForeignKeyField(User, backref="collections", on_delete="CASCADE")
    name = CharField()


__all__ = ["WordCollection"]
