import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const PREFIX = "enc:v1:";

class SecretConfigurationError extends Error {}

function encryptionKey(): Buffer {
  const configured = process.env.OPENCREWBOT_ENCRYPTION_KEY;
  if (!configured || configured.length < 32) {
    throw new SecretConfigurationError("Set OPENCREWBOT_ENCRYPTION_KEY to at least 32 characters to store MCP credentials securely.");
  }
  return createHash("sha256").update(configured, "utf8").digest();
}

export function encryptSecret(value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `${PREFIX}${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${ciphertext.toString("base64")}`;
}

export function decryptSecret(value: string): string {
  if (!value.startsWith(PREFIX)) return value;
  const [ivEncoded, tagEncoded, ciphertextEncoded] = value.slice(PREFIX.length).split(":");
  if (!ivEncoded || !tagEncoded || !ciphertextEncoded) throw new SecretConfigurationError("Stored MCP credential has an invalid encrypted format.");
  try {
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivEncoded, "base64"));
    decipher.setAuthTag(Buffer.from(tagEncoded, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertextEncoded, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch (error) {
    if (error instanceof SecretConfigurationError) throw error;
    throw new SecretConfigurationError("MCP credential decryption failed. Check OPENCREWBOT_ENCRYPTION_KEY.");
  }
}

export function isEncryptedSecret(value: string): boolean {
  return value.startsWith(PREFIX);
}
