import { Timestamp } from "firebase-admin/firestore";
import { check } from "../spending_contracts.js";

export const MAX_INTEGER = 9007199254740991n;
export interface DiagnosticDeployment {
  readonly host: "127.0.0.1"; readonly port: number; readonly database: string;
  readonly user: string; readonly identity: string; readonly projectId: string; readonly lifecycle?: 2;
}
export interface Metrics {
  poolWaitMs: number; auditMs: number; writeMs: number; commitMs: number;
  totalMs: number; disposition: "confirmed" | "aborted" | "uncertain";
}
export interface Command { readonly uid: string; readonly kind: "credit" | "spend"; readonly id: string; readonly token: string }
export interface ExactTime { readonly seconds: number; readonly nanoseconds: number }
export interface Funding { readonly purchaseId: string; readonly coins: number }
export interface Source extends ExactTime { readonly purchaseId: string; readonly available: number }
/** Fixed transport-safe state; never attach a driver error, SQL, UID or token. */
export class TransactionFault extends Error {
  constructor(readonly disposition: "aborted" | "uncertain", readonly reason: "serialization" | "unavailable" | "in-progress") {
    super("spending-unavailable"); this.name = "TransactionFault";
  }
}
/** Parse PostgreSQL integer text without coercion or an unsafe global type parser. */
export function integer(value: unknown, signed = false): number {
  check(typeof value === "string" && /^-?(0|[1-9][0-9]*)$/u.test(value));
  const n = BigInt(value); check(n <= MAX_INTEGER && n >= (signed ? -MAX_INTEGER : 0n));
  return Number(n);
}
/** Retain nanoseconds separately; Date is used only for the existing public ISO DTO. */
export function exactTime(value: ExactTime): ExactTime {
  const t = new Timestamp(value.seconds, value.nanoseconds);
  check(Number.isSafeInteger(value.seconds) && Number.isSafeInteger(value.nanoseconds));
  return Object.freeze({ seconds: t.seconds, nanoseconds: t.nanoseconds });
}
export function now(): ExactTime { return exactTime(Timestamp.now()); }
export function iso(seconds: unknown, nano: unknown): string {
  return new Timestamp(integer(seconds, true), integer(nano)).toDate().toISOString();
}
