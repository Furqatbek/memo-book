"""Provider registry. Real providers register here as they are integrated."""
from app.config import get_settings
from app.domain.errors import DomainError, ErrorCode
from app.payments import rikipay
from app.payments.dev import DevPaymentProvider

_dev = DevPaymentProvider()
_rikipay = rikipay.RikiPayProvider()


def available_providers() -> list[str]:
    """Providers the CHECKOUT response hands the page something to start.

    Riki Pay is deliberately not one of them even when it is switched on: a
    Riki Pay request starts a clock, so it is opened from the order page,
    when the customer is looking at it (A114).
    """
    names = []
    if get_settings().dev_payments_enabled:
        names.append(_dev.name)
    return names


def get_provider(name: str):
    if name == _dev.name and get_settings().dev_payments_enabled:
        return _dev
    # Unknown until BOTH the shop id and its key are set — so a deployment
    # that never heard of Riki Pay answers its webhook exactly as it answers
    # any other made-up provider name.
    if name == _rikipay.name and rikipay.configured():
        return _rikipay
    raise DomainError(ErrorCode.NOT_FOUND, f"unknown payment provider {name!r}")
