"""Recognize retailer delivery confirmations in captures and stored shipments."""
from sqlalchemy import func, or_

_DELIVERED_STATUSES = ("delivered", "delivered.", "picked up", "picked_up")
_DELIVERED_PREFIXES = (
    "delivered on ", "delivered to ", "delivered at ", "delivered today", "delivered yesterday",
    *(f"delivered {day}" for day in (
        "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
    )),
    *(f"delivered {month}" for month in (
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    )),
)


def store_status_is_delivered(status: str | None) -> bool:
    value = (status or "").strip().lower()
    return value in _DELIVERED_STATUSES or value.startswith(_DELIVERED_PREFIXES)


def store_status_is_delivered_sql(column):
    value = func.lower(func.trim(column))
    return or_(value.in_(_DELIVERED_STATUSES), *(value.startswith(prefix) for prefix in _DELIVERED_PREFIXES))
