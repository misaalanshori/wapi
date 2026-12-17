import { DisconnectReason } from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";

export enum DisconnectAction {
  Reconnect = "reconnect",
  WipeAndRepair = "wipe_and_repair",
}

export interface DisconnectDecision {
  action: DisconnectAction;
  backoffMs: number;
}

export function getDisconnectAction(
  error: Error | Boom | undefined,
  retryCount: number = 0
): DisconnectDecision {
  const statusCode = (error as Boom)?.output?.statusCode;

  if (statusCode === DisconnectReason.restartRequired) {
    return {
      action: DisconnectAction.Reconnect,
      backoffMs: 0,
    };
  }

  if (statusCode === DisconnectReason.loggedOut) {
    return {
      action: DisconnectAction.WipeAndRepair,
      backoffMs: 0,
    };
  }

  if (statusCode === DisconnectReason.connectionReplaced) {
    return {
      action: DisconnectAction.Reconnect,
      backoffMs: 60_000,
    };
  }

  // connectionClosed (428), timedOut (408), connectionLost, or other transient
  // Exponential backoff capped at 30s with jitter
  const base = Math.min(1000 * Math.pow(2, Math.min(retryCount, 5)), 30_000);
  const jitter = Math.floor(Math.random() * 1000);
  const backoffMs = Math.min(base + jitter, 30_000);

  return {
    action: DisconnectAction.Reconnect,
    backoffMs,
  };
}

/**
 * Distinguishes definitive WhatsApp session revocations (explicit `device_removed`
 * conflict or intentional client logout) from ambiguous `401` stream errors that should
 * be verified with a reconnect attempt before discarding stored credentials.
 */
export function isDefinitiveLogoutError(error: Error | Boom | undefined): boolean {
  const boom = error as Boom | undefined;
  if (boom?.output?.statusCode !== DisconnectReason.loggedOut) {
    return false;
  }

  if (/intentional logout/i.test(boom?.message || "")) {
    return true;
  }

  const data = (boom as any)?.data;
  if (data?.reason === "device_removed" || data?.attrs?.type === "device_removed") {
    return true;
  }

  return false;
}
