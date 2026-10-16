"""Codex login validation: python3 -m unittest discover -s tools -p 'test_codex_auth.py'.

Failure inventory: the worker refuses an expired login Codex CLI could renew, so
the instance cannot boot; the worker accepts an expired login with no refresh
token, a mismatched identity or an API key; the coordinator or Mac publication
starts accepting expired logins; refusal text contains token material.
"""

import base64
import json
import time
import unittest

import factory_credentials as credentials


KEY = "codex/auth.json"


def login(exp, refresh="synthetic-refresh-secret", account="account-a", token_account=None):
    claims = {
        "exp": exp,
        "https://api.openai.com/auth": {
            "chatgpt_account_id": token_account or account, "user_id": "user-a",
        },
    }
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    tokens = {"access_token": "e30." + payload + ".synthetic-signature", "account_id": account}
    if refresh is not None:
        tokens["refresh_token"] = refresh
    return json.dumps({"auth_mode": "chatgpt", "OPENAI_API_KEY": None, "tokens": tokens}).encode()


class CodexLoginValidation(unittest.TestCase):
    def refused(self, data, consumer):
        with self.assertRaises(credentials.CredentialError) as raised:
            credentials.validate(KEY, data, consumer=consumer)
        self.assertNotIn("synthetic", str(raised.exception))
        return str(raised.exception)

    def test_worker_accepts_expired_or_near_expiry_login_codex_can_renew(self):
        for exp in (time.time() - 86_400, time.time() + 30):
            with self.subTest(exp=exp):
                data = login(exp)
                self.assertEqual(credentials.validate(KEY, data, consumer="worker"), data)

    def test_worker_still_requires_a_refresh_token_and_matching_identity_when_expired(self):
        expired = time.time() - 60
        for data in (login(expired, refresh=None), login(expired, account="account-a",
                                                          token_account="account-b")):
            with self.subTest(data=len(data)):
                self.refused(data, "worker")
        self.refused(login(expired, refresh=""), "worker")
        self.refused(json.dumps({"auth_mode": "apikey", "OPENAI_API_KEY": "synthetic-key"}).encode(),
                     "worker")

    def test_coordinator_and_publication_keep_refusing_expired_logins(self):
        for consumer in ("coordinator", None):
            for exp in (time.time() - 60, time.time() + 30):
                with self.subTest(consumer=consumer, exp=exp):
                    self.assertIn("expired or near expiry", self.refused(login(exp), consumer))

    def test_valid_logins_are_accepted_by_every_consumer(self):
        valid = login(time.time() + 86_400, refresh=None)
        for consumer in ("worker", "coordinator", None):
            with self.subTest(consumer=consumer):
                self.assertEqual(credentials.validate(KEY, valid, consumer=consumer), valid)


if __name__ == "__main__":
    unittest.main()
