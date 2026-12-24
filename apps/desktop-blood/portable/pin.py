"""Guardian PIN prompts for the Windows and Linux desktop hosts."""

from hmac import compare_digest
import sys
from time import monotonic

_SERVICE = "org.loomtv.blood.guardian"
_ACCOUNT = "local-guardian"
_failures = 0
_retry_after = 0.0


def _vault():
    # Instantiate only the system backend. Never use plugins or plaintext fallbacks.
    if sys.platform == "win32":
        from keyring.backends.Windows import WinVaultKeyring
        return WinVaultKeyring()
    if sys.platform.startswith("linux"):
        from keyring.backends.SecretService import Keyring
        return Keyring()
    return None


def _ask(owner, title):
    from tkinter import simpledialog

    value = simpledialog.askstring(
        "LoomTV", title, parent=owner, show="*"
    )
    if value and 6 <= len(value) <= 12 and value.isascii() and value.isdigit():
        return value
    return None


def pin(mode):
    """Return 1 only after a successful operation against a trusted vault."""
    global _failures, _retry_after
    if mode not in (0, 1, 2, 3):
        return 0
    temporary = None
    try:
        vault = _vault()
        if vault is None or not vault.priority:
            return 0
        if mode == 3:
            return 1
        if monotonic() < _retry_after:
            return 0
        stored = vault.get_password(_SERVICE, _ACCOUNT)
        if stored is None and mode != 1:
            return 0
        import tkinter as tk
        owner = tk._default_root
        if owner is None:
            temporary = tk.Tk()
            temporary.withdraw()
            owner = temporary
        if stored is not None:
            attempt = _ask(owner, "Enter the guardian PIN for this device.")
            if not attempt:
                return 0
            if not compare_digest(stored, attempt):
                _failures += 1
                if _failures >= 5:
                    _retry_after = monotonic() + 30
                    _failures = 0
                return 0
            _failures = 0
            if mode != 2:
                return 1
        value = _ask(owner, "Choose a guardian PIN of 6 to 12 digits.")
        if not value or not compare_digest(value, _ask(owner, "Confirm your new PIN.") or ""):
            return 0
        vault.set_password(_SERVICE, _ACCOUNT, value)
        return int(compare_digest(vault.get_password(_SERVICE, _ACCOUNT) or "", value))
    except Exception:
        # A locked or missing vault may raise backend-specific errors. Never log
        # exceptions from a credential provider or continue without verification.
        return 0
    finally:
        if temporary is not None:
            temporary.destroy()
