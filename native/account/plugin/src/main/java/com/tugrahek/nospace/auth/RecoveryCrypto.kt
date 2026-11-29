package com.tugrahek.nospace.auth

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.security.KeyStore
import java.nio.CharBuffer
import java.nio.charset.CodingErrorAction
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** The production provider has no software/fallback key path. Tests inject a separate key port. */
internal interface RecoveryKeyPort { fun key(existingData: Boolean): SecretKey }

internal class AndroidRecoveryKey(private val alias: String) : RecoveryKeyPort {
    override fun key(existingData: Boolean): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (store.containsAlias(alias)) {
            return store.getKey(alias, null) as? SecretKey ?: throw RecoveryFailure("key_unavailable")
        }
        if (existingData) throw RecoveryFailure("key_unavailable")
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true).build())
            generateKey()
        }
    }
}

/** AEAD envelope: version byte, provider-generated 96-bit IV, ciphertext and 128-bit tag. */
internal class RecoveryCrypto(private val keys: RecoveryKeyPort) {
    fun seal(plain: ByteArray, aad: ByteArray, existingData: Boolean): ByteArray = safe {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, keys.key(existingData))
        val iv = cipher.iv
        if (iv.size != IV_BYTES) throw RecoveryFailure("crypto_unavailable")
        cipher.updateAAD(aad)
        byteArrayOf(VERSION.toByte()) + iv + cipher.doFinal(plain)
    }

    fun open(envelope: ByteArray, aad: ByteArray): ByteArray = safe {
        if (envelope.size < 1 + IV_BYTES + TAG_BYTES || envelope[0].toInt() != VERSION) {
            throw RecoveryFailure("invalid_envelope")
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, keys.key(true), GCMParameterSpec(TAG_BYTES * 8, envelope, 1, IV_BYTES))
        cipher.updateAAD(aad)
        cipher.doFinal(envelope, 1 + IV_BYTES, envelope.size - 1 - IV_BYTES)
    }

    companion object {
        const val VERSION = 1
        const val IV_BYTES = 12
        const val TAG_BYTES = 16

        /** Length-prefixed UTF-8 components are canonical and cannot alias delimiter-containing UIDs. */
        fun aad(packageName: String, deployment: String, owner: String, storeId: String): ByteArray {
            val bytes = ByteArrayOutputStream()
            DataOutputStream(bytes).use { out ->
                listOf("nospace.purchase-recovery", VERSION.toString(), packageName, deployment, owner, storeId)
                    .forEach { value ->
                        val buffer = Charsets.UTF_8.newEncoder().onMalformedInput(CodingErrorAction.REPORT)
                            .onUnmappableCharacter(CodingErrorAction.REPORT).encode(CharBuffer.wrap(value))
                        val encoded = ByteArray(buffer.remaining()); buffer.get(encoded)
                        out.writeInt(encoded.size); out.write(encoded)
                    }
            }
            return bytes.toByteArray()
        }

        private fun <T> safe(action: () -> T): T = try { action() }
        catch (failure: RecoveryFailure) { throw failure }
        catch (_: Exception) { throw RecoveryFailure("crypto_unavailable") }
    }
}
