"""Secret encryption using AES-256-GCM."""

import json
import os
import re
from typing import Any, Dict, Tuple

from cryptography.hazmat.backends import default_backend
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

from ..types import EncryptionError

# Version 1 payloads (no "v" field) used one static salt and 100,000
# iterations for every record. They are still read, never written.
LEGACY_SALT = b"secfn-salt-v1"
LEGACY_ITERATIONS = 100_000
PAYLOAD_VERSION = 2
# Bounds on the iteration count a stored payload may ask for: at least the
# legacy count, and at most a small multiple of the count used on write, so a
# tampered record cannot stall a reader.
MIN_ITERATIONS = LEGACY_ITERATIONS
MAX_ITERATIONS = 1_000_000
# Every version 2 record is written with a 16-byte salt.
SALT_LENGTH = 16
SALT_HEX = re.compile(r"[0-9a-fA-F]{%d}" % (SALT_LENGTH * 2))


class SecretEncryption:
    """Handles encryption and decryption of secrets using AES-256-GCM.

    Each record gets its own random PBKDF2 salt, stored with the iteration
    count in a versioned payload, so a guessing table built for one record or
    deployment does not apply to another.
    """

    def __init__(self) -> None:
        """Initialize encryption handler."""
        self.algorithm = "aes-256-gcm"
        self.key_length = 32  # 256 bits
        self.nonce_length = 12  # 96 bits (recommended for GCM)
        self.salt_length = SALT_LENGTH
        self.iterations = 210_000

    async def encrypt(self, plaintext: str, master_key: str) -> str:
        """Encrypt plaintext using AES-256-GCM.

        Args:
            plaintext: Text to encrypt
            master_key: Master key for encryption

        Returns:
            JSON string containing nonce, ciphertext, and tag

        Raises:
            EncryptionError: If encryption fails
        """
        try:
            # Never write a record that decrypt() would refuse to read.
            if self.salt_length != SALT_LENGTH or not (
                MIN_ITERATIONS <= self.iterations <= MAX_ITERATIONS
            ):
                raise ValueError("salt length or iteration count outside the readable bounds")

            # Derive encryption key from master key with a fresh salt
            salt = os.urandom(self.salt_length)
            key = self._derive_key(master_key, salt, self.iterations)

            # Generate random nonce
            nonce = os.urandom(self.nonce_length)

            # Create AESGCM cipher
            aesgcm = AESGCM(key)

            # Encrypt (returns ciphertext + tag)
            ciphertext = aesgcm.encrypt(nonce, plaintext.encode("utf-8"), None)

            # Return as JSON with nonce and ciphertext
            return json.dumps(
                {
                    "v": PAYLOAD_VERSION,
                    "kdf": "pbkdf2-sha256",
                    "iterations": self.iterations,
                    "salt": salt.hex(),
                    "nonce": nonce.hex(),
                    "ciphertext": ciphertext.hex(),
                }
            )
        except Exception as e:
            raise EncryptionError(f"Encryption failed: {e}") from e

    async def decrypt(self, ciphertext_json: str, master_key: str) -> str:
        """Decrypt ciphertext using AES-256-GCM.

        Args:
            ciphertext_json: JSON string from encrypt()
            master_key: Master key for decryption

        Returns:
            Decrypted plaintext

        Raises:
            EncryptionError: If decryption fails or authentication fails
        """
        try:
            # Parse JSON
            data: Dict[str, Any] = json.loads(ciphertext_json)
            nonce = bytes.fromhex(data["nonce"])
            ciphertext = bytes.fromhex(data["ciphertext"])
            salt, iterations = self._kdf_parameters(data)

            # Derive encryption key from master key
            key = self._derive_key(master_key, salt, iterations)

            # Create AESGCM cipher
            aesgcm = AESGCM(key)

            # Decrypt and verify authentication tag
            plaintext_bytes = aesgcm.decrypt(nonce, ciphertext, None)

            return plaintext_bytes.decode("utf-8")
        except Exception as e:
            raise EncryptionError(f"Decryption failed: {e}") from e

    @staticmethod
    def _kdf_parameters(data: Dict[str, Any]) -> Tuple[bytes, int]:
        """Read the salt and iteration count a payload was written with."""
        version = data.get("v")
        if version is None:
            return LEGACY_SALT, LEGACY_ITERATIONS
        if version != PAYLOAD_VERSION or data.get("kdf") != "pbkdf2-sha256":
            raise ValueError(f"unsupported payload version {version!r}")
        iterations = data["iterations"]
        if (
            not isinstance(iterations, int)
            or isinstance(iterations, bool)
            or not MIN_ITERATIONS <= iterations <= MAX_ITERATIONS
        ):
            raise ValueError("invalid iteration count")
        salt_hex = data["salt"]
        # Check the exact hex form before decoding, so an oversized salt is
        # never decoded and whitespace (which bytes.fromhex skips) cannot
        # shorten it.
        if not isinstance(salt_hex, str) or not SALT_HEX.fullmatch(salt_hex):
            raise ValueError("invalid salt")
        return bytes.fromhex(salt_hex), iterations

    def _derive_key(self, master_key: str, salt: bytes, iterations: int) -> bytes:
        """Derive encryption key from master key using PBKDF2.

        Args:
            master_key: Master key string
            salt: Salt stored with the record
            iterations: PBKDF2 iteration count stored with the record

        Returns:
            Derived key bytes
        """
        kdf = PBKDF2HMAC(
            algorithm=hashes.SHA256(),
            length=self.key_length,
            salt=salt,
            iterations=iterations,
            backend=default_backend(),
        )
        return kdf.derive(master_key.encode("utf-8"))
