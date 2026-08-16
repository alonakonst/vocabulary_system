"""One committed weekly goal target per user, locked to a specific week."""
from datetime import datetime

from peewee import BooleanField, CharField, DateField, DateTimeField, ForeignKeyField, IntegerField

from .base import Base
from .user import User


class GoalCommitment(Base):
    user = ForeignKeyField(User, backref="goal_commitments", on_delete="CASCADE")
    # "add_words" | "master_words" | "complete_collections" | "practice_words" | "practice_collections"
    goal_type = CharField()
    target = IntegerField(default=5)
    # The system-recommended target shown at commit time; target == recommended_target
    # means the user confirmed the suggestion as-is, otherwise they edited it.
    recommended_target = IntegerField(null=True)
    week_start = DateField()  # Monday of the committed week
    week_end = DateField()    # Sunday of the committed week
    committed_at = DateTimeField(default=datetime.utcnow)
    finalized = BooleanField(default=False)
    final_result = IntegerField(null=True)   # frozen progress, set only on acknowledge
    acknowledged_at = DateTimeField(null=True)

    class Meta:
        indexes = ((("user", "goal_type", "week_start"), True),)


__all__ = ["GoalCommitment"]
