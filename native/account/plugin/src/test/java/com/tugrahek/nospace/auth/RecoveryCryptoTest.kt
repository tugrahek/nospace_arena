package com.tugrahek.nospace.auth

import org.junit.Assert.*
import org.junit.Test
import javax.crypto.spec.SecretKeySpec

class RecoveryCryptoTest {
    private val fixture = RecoveryFixture()
    private val aad = RecoveryCrypto.aad("app", "test", "owner", "store")
    private val plain = RecoveryFixture.TOKEN.toByteArray()

    @Test fun authenticatedRoundTripUsesFreshProviderIvs() {
        val ivs = mutableSetOf<String>()
        repeat(50) {
            val encrypted = fixture.crypto.seal(plain, aad, false)
            assertArrayEquals(plain, fixture.crypto.open(encrypted, aad))
            assertFalse(encrypted.toString(Charsets.UTF_8).contains(RecoveryFixture.TOKEN))
            assertTrue(ivs.add(encrypted.sliceArray(1..12).joinToString()))
        }
    }
    @Test fun everyAadComponentIsAuthenticatedAndLengthDelimited() {
        val encrypted = fixture.crypto.seal(plain, aad, false)
        for (changed in listOf(RecoveryCrypto.aad("other", "test", "owner", "store"),
            RecoveryCrypto.aad("app", "production", "owner", "store"),
            RecoveryCrypto.aad("app", "test", "other", "store"), RecoveryCrypto.aad("app", "test", "owner", "other"))) {
            fixture.expect { fixture.crypto.open(encrypted, changed) }
        }
        assertFalse(RecoveryCrypto.aad("ab", "c", "d", "e").contentEquals(RecoveryCrypto.aad("a", "bc", "d", "e")))
    }
    @Test fun ciphertextTagIvAndVersionTamperingFailClosed() {
        val encrypted = fixture.crypto.seal(plain, aad, false)
        for (index in listOf(0, 1, 13, encrypted.lastIndex)) {
            val broken = encrypted.clone(); broken[index] = (broken[index].toInt() xor 1).toByte()
            fixture.expect { fixture.crypto.open(broken, aad) }
        }
        fixture.expect { fixture.crypto.open(byteArrayOf(1, 2), aad) }
    }
    @Test fun invalidatedOrReplacedKeysNeverFallbackToPlaintext() {
        val encrypted = fixture.crypto.seal(plain, aad, false)
        fixture.keys.missing = true
        fixture.expect("key_unavailable") { fixture.crypto.open(encrypted, aad) }
        fixture.expect("key_unavailable") { fixture.crypto.seal(plain, aad, true) }
        fixture.keys.missing = false
        fixture.keys.key = SecretKeySpec(ByteArray(32) { 7 }, "AES")
        fixture.expect { fixture.crypto.open(encrypted, aad) }
    }
    @Test fun codecRejectsSchemaRevisionTrailingBytesMalformedUtf8AndInvalidFields() {
        val valid = RecoverySnapshot("a".repeat(32), "owner-a", 1, fixture.checkout(), "", 0, 0)
        val encoded = RecoveryCodec.encode(valid)
        assertArrayEquals(encoded, RecoveryCodec.encode(RecoveryCodec.decode(encoded)))
        fixture.expect { RecoveryCodec.decode(encoded + byteArrayOf(0)) }
        val schema = encoded.clone(); schema[7] = 3
        fixture.expect { RecoveryCodec.decode(schema) }
        val malformed = encoded.clone(); malformed[12] = 0xFF.toByte()
        fixture.expect { RecoveryCodec.decode(malformed) }
        for (revision in listOf(0L, -1L, RecoveryCodec.MAX_REVISION + 1)) {
            fixture.expect { RecoveryCodec.encode(RecoverySnapshot(valid.id, valid.owner, revision, valid.checkout, "", 0, 0)) }
        }
        fixture.expect { RecoveryCodec.encode(valid.updated(submissions = 6)) }
        fixture.expect { RecoveryCodec.encode(valid.updated(token = "a".repeat(16385))) }
        fixture.expect { RecoveryCodec.encode(valid.updated(token = "bad\nsecret")) }
        fixture.expect { RecoveryCodec.encode(valid.updated(nextAttemptAt = -1)) }
    }
    @Test fun codecRejectsContradictoryOwnershipAttributionAndCalendar() {
        fixture.expect { RecoveryCodec.encode(RecoverySnapshot("a".repeat(32), "owner-a", 1, null, "token", 0, 0)) }
        val c = fixture.checkout()
        val bad = listOf(RecoveryCheckout(c.intentId, "coins_unknown", c.accountBinding, c.profileId, "buy", "", c.expiresAt),
            RecoveryCheckout(c.intentId, c.sku, c.accountBinding, "c".repeat(64), "buy", "", c.expiresAt),
            RecoveryCheckout(c.intentId, c.sku, c.accountBinding, c.profileId, "buy", "", "2026-02-30T19:00:00.000Z"))
        for (checkout in bad) fixture.expect { RecoveryCodec.encode(RecoverySnapshot("a".repeat(32), "owner-a", 1, checkout, "", 0, 0)) }
    }
}
